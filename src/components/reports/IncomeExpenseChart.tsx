'use client'

import { useTranslations } from 'next-intl'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from 'recharts'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { formatCurrency } from '@/lib/utils'
import { CHART_TOOLTIP_PROPS } from '@/components/reports/chart-tooltip'

export interface MonthlyDataPoint {
  label: string
  income: number
  expenses: number
}

interface IncomeExpenseChartProps {
  months: MonthlyDataPoint[]
}

export function IncomeExpenseChart({ months }: IncomeExpenseChartProps) {
  const t = useTranslations('reports')
  if (months.length === 0) return null

  return (
    <Card className="mb-4">
      <CardHeader>
        <CardTitle className="text-base">{t('chart_income_expenses')}</CardTitle>
      </CardHeader>
      <CardContent>
        <ResponsiveContainer width="100%" height={300}>
          <BarChart
            data={months}
            margin={{ top: 5, right: 30, left: 20, bottom: 5 }}
          >
            <CartesianGrid strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="label" tick={{ fontSize: 12 }} />
            <YAxis
              tickFormatter={(v) => new Intl.NumberFormat('sv-SE', { notation: 'compact' }).format(v)}
            />
            <Tooltip
              {...CHART_TOOLTIP_PROPS}
              formatter={(value, name) => [
                formatCurrency(Number(value)),
                name === 'income' ? t('chart_income') : t('chart_expenses'),
              ]}
            />
            <Legend
              verticalAlign="top"
              align="right"
              iconType="square"
              iconSize={10}
              wrapperStyle={{ fontSize: 12, paddingBottom: 8 }}
              formatter={(value) => (value === 'income' ? t('chart_income') : t('chart_expenses'))}
            />
            <Bar dataKey="income" fill="hsl(var(--chart-1))" radius={[4, 4, 0, 0]} />
            <Bar dataKey="expenses" fill="hsl(var(--chart-2))" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </CardContent>
    </Card>
  )
}
