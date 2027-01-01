import type { PoolClient } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { SIE_IMPORT_IN_PLACE_JOB_FILTER } from '@/lib/bookkeeping/sie-import-in-place'

/**
 * Exercise the production orchestration against real SQL in the staging test
 * transaction. HTTP transport is replaced; RPC bodies and constraints are real.
 * This is separate from the committed, concurrent staging acceptance runner.
 */
export function stagingSIEClient(client:PoolClient,source:string):SupabaseClient {
  const identifier = (value:string) => {
    if (!/^[a-z_][a-z_0-9]*$/.test(value)) throw new Error(`Unsafe test identifier ${value}`)
    return `"${value}"`
  }
  // A column or a path into its jsonb, as PostgREST writes it: job_result->details->openingBalanceBooked.
  const column = (value:string) => {
    const [name,...keys] = value.split('->')
    if (keys.some(key=>!/^[A-Za-z_][A-Za-z_0-9]*$/.test(key))) throw new Error(`Unsafe test path ${value}`)
    return [identifier(name),...keys.map(key=>`'${key}'`)].join('->')
  }
  const selected = (value:string) => {
    const alias = value.indexOf(':')
    return alias < 0 ? column(value) : `${column(value.slice(alias+1))} AS ${identifier(value.slice(0,alias))}`
  }
  function from(table:string) {
    let columns = '*'
    const values:unknown[] = [], where:string[] = [], order:string[] = []
    let offset = 0,limit = 1000,single = false,countOnly = false
    const filter = (column:string,op:string,value:unknown) => {
      const parts=column.split(/->>?/);let sql=identifier(parts[0]);
      for(let i=1;i<parts.length;i++){if(!/^[A-Za-z_][A-Za-z_0-9]*$/.test(parts[i]))throw new Error('Unsafe JSON key');sql+=(i===parts.length-1&&column.includes('->>')?'->>':'->')+`'${parts[i]}'`}
      values.push(value);where.push(`${sql} ${op} $${values.length}`);return builder
    }
    const builder = {
      select(value:string,options?:{count?:'exact';head?:boolean}) {
        countOnly = options?.count === 'exact' && options.head === true
        columns = value === '*' ? '*' : value.split(',').map(s=>selected(s.trim())).join(',');return builder},
      eq(column:string,value:unknown) {return filter(column,'=',value)},
      gt(column:string,value:unknown) {return filter(column,'>',value)},
      neq(column:string,value:unknown) {return filter(column,'<>',value)},
      gte(column:string,value:unknown) {return filter(column,'>=',value)},
      lte(column:string,value:unknown) {return filter(column,'<=',value)},
      lt(column:string,value:unknown) {return filter(column,'<',value)},
      in(column:string,list:unknown[]) {
        values.push(list);where.push(`${identifier(column)} = ANY($${values.length})`);return builder},
      is(column:string,value:null) {
        if (value !== null) throw new Error('The test client supports is(column,null) only')
        where.push(`${identifier(column)} IS NULL`);return builder},
      not(path:string,op:'is',value:null) {
        if (op !== 'is' || value !== null) throw new Error('The test client supports not(path,is,null) only')
        where.push(`${column(path)} IS NOT NULL`);return builder},
      or(filters:string) {
        if (filters !== SIE_IMPORT_IN_PLACE_JOB_FILTER) throw new Error('The test client supports or() with SIE_IMPORT_IN_PLACE_JOB_FILTER only')
        where.push("(job_state IS NULL OR (job_state = 'completed' AND job_kind = 'import'))");return builder},
      order(column:string,options?:{ascending?:boolean}) {order.push(`${identifier(column)} ${options?.ascending === false ? 'DESC':'ASC'}`);return builder},
      range(start:number,end:number) {offset=start;limit=end-start+1;return builder},
      limit(value:number) {limit=value;return builder},
      maybeSingle() {single=true;return builder},
      async then(resolve:(value:unknown)=>unknown,reject?:(reason:unknown)=>unknown) {
        try {
          if (countOnly) {
            const counted = await client.query(`SELECT count(*)::int AS n FROM public.${identifier(table)} ${where.length?'WHERE '+where.join(' AND '):''}`,values)
            return resolve({data:null,count:counted.rows[0].n,error:null})
          }
          const result = await client.query(`SELECT ${columns} FROM public.${identifier(table)} ${where.length?'WHERE '+where.join(' AND '):''}
            ${order.length?'ORDER BY '+order.join(','):''} OFFSET ${offset} LIMIT ${limit}`,values)
          return resolve({data:single ? result.rows[0] ?? null : result.rows,error:null})
        } catch(error) {return reject?.(error)}
      },
    }
    return builder
  }
  return {from,storage:{from:()=>({download:async()=>({data:new Blob([source]),error:null})})},
    async rpc(name:string,args:Record<string,unknown>) {
      const pairs = Object.entries(args)
      await client.query('SAVEPOINT simulated_request')
      try {
        const result = await client.query(`SELECT to_jsonb(r) AS data FROM public.${identifier(name)}(${pairs.map(([key],i)=>`${identifier(key)} => $${i+1}`).join(',')}) r`,
          pairs.map(([,value])=>value !== null && typeof value === 'object' ? JSON.stringify(value) : value))
        await client.query('RELEASE SAVEPOINT simulated_request')
        return {data:result.rows[0]?.data,error:null}
      } catch(error) {
        await client.query('ROLLBACK TO SAVEPOINT simulated_request')
        return {data:null,error}
      }
    },
  } as unknown as SupabaseClient
}
