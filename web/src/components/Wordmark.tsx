/**
 * The Yama wordmark (design/logo/yama-wordmark.svg): YAMA in caps, the two A's without crossbars
 * rising a little above the cap line as two peaks. Drawn in currentColor; size it by height.
 */
export function Wordmark({ className, title = "Yama" }: { className?: string; title?: string }) {
  return (
    <svg className={className} viewBox="0 -8 280 110" role="img" aria-label={title} focusable="false">
      <g fill="currentColor">
        <path d="M0 0H20L32 30L44 0H64L42 56V100H22V56Z" />
        <path d="M60 100L92 -6L124 100H104L92 60L80 100Z" />
        <path d="M134 100V0H152L170 44L188 0H206V100H186V40L170 79L154 40V100Z" />
        <path d="M216 100L248 -6L280 100H260L248 60L236 100Z" />
      </g>
    </svg>
  );
}

/**
 * The Yama mark (design/logo/yama-icon.svg without its ground): the two peaks, the near one in
 * currentColor over the far one in --dim, with a stroke of the ground between them. For the slim
 * laptop rail, where the wordmark doesn't fit. Size it by height.
 */
export function YamaMark({ className, title = "Yama" }: { className?: string; title?: string }) {
  return (
    <svg className={className} viewBox="13 23 74 54" role="img" aria-label={title} focusable="false">
      <path d="M46 76L66 40L86 76H74L66 61.6L58 76Z" fill="var(--dim)" />
      <path d="M14 76L38 24L62 76H49L38 52.2L27 76Z" fill="currentColor" stroke="var(--ground)" strokeWidth="4" paintOrder="stroke" />
    </svg>
  );
}
