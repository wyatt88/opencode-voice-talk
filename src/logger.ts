/* Tiny logger that respects the debug flag. */

export interface Logger {
  info(msg: string, ...rest: unknown[]): void
  warn(msg: string, ...rest: unknown[]): void
  error(msg: string, ...rest: unknown[]): void
  debug(msg: string, ...rest: unknown[]): void
}

export function createLogger(debug: boolean): Logger {
  return {
    info: (m, ...r) => console.error(`[info] ${m}`, ...r),
    warn: (m, ...r) => console.error(`[warn] ${m}`, ...r),
    error: (m, ...r) => console.error(`[error] ${m}`, ...r),
    debug: (m, ...r) => {
      if (debug) console.error(`[debug] ${m}`, ...r)
    },
  }
}
