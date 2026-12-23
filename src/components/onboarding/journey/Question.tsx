'use client'

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { InkText } from './ink'

/** The longest pause between the two clicks of a double click (the default on Windows and macOS). */
const DOUBLE_CLICK_MS = 500

/**
 * Question scaffold: serif inked title, optional sub line, optional "?"
 * help popover (Esc closes), optional one-line attention text (.jny-attn),
 * and the answer surface as children. One question on screen at a time.
 *
 * A question takes no click in the first half second it is on screen: its
 * answers stand where the last question's stood, so the second click of a
 * double click landed on one of them. It answered a question nobody had read,
 * and on the last one it created the company.
 */
interface QuestionProps {
  title: string
  sub?: ReactNode
  info?: ReactNode
  attn?: ReactNode
  children?: ReactNode
}

export default function Question({ title, sub, info, attn, children }: QuestionProps) {
  const [infoOpen, setInfoOpen] = useState(false)
  const infoId = useId()

  // A new question closes the previous question's popover (render-time
  // derived-state reset, the lint-sanctioned pattern).
  const [lastTitle, setLastTitle] = useState(title)
  if (title !== lastTitle) {
    setLastTitle(title)
    setInfoOpen(false)
  }

  const shownAt = useRef(0)
  useEffect(() => {
    shownAt.current = performance.now()
  }, [title])

  useEffect(() => {
    if (!infoOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInfoOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [infoOpen])

  return (
    <div
      className="jny-qstep"
      key={title}
      onClickCapture={(e) => {
        if (e.timeStamp - shownAt.current >= DOUBLE_CLICK_MS) return
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <h1 className="jny-qtitle">
        <InkText text={title} />
      </h1>
      {(sub || info) && (
        <p className="jny-qsub">
          {sub}
          {info ? (
            <button
              type="button"
              className={`jny-qhelp${infoOpen ? ' is-on' : ''}`}
              aria-label="Mer information"
              aria-expanded={infoOpen}
              aria-controls={infoId}
              onClick={() => setInfoOpen((v) => !v)}
            >
              ?
            </button>
          ) : null}
        </p>
      )}
      {info && infoOpen ? (
        <p className="jny-qinfo" id={infoId}>
          {info}
        </p>
      ) : null}
      {attn ? <p className="jny-attn">{attn}</p> : null}
      {children}
    </div>
  )
}
