/** The marks the connection rows start with: Kopplingar and the pages behind its rows. */

/** 28px tile holding a brand mark, so every connection row starts the same way. */
export function LogoTile({ children }: { children: React.ReactNode }) {
  return (
    <span className="grid h-7 w-7 shrink-0 place-items-center overflow-hidden bg-secondary">
      {children}
    </span>
  )
}

export function ImgLogo({ src }: { src: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" className="h-full w-full bg-white object-contain p-1" />
}
