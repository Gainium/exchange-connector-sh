/**
 * Whether a venue's error refuses the symbol, or the parameters, of a fills
 * read that named one (spec 085 §1.4): a delisted contract, for example. Read
 * off the message, because the venues do not document which code they answer.
 * A receive-window or timestamp error names a parameter too, but passes.
 */
export const refusesSymbol = (message: unknown): boolean =>
  /symbol|contract|param/i.test(`${message}`) &&
  !/recv_?window|timestamp/i.test(`${message}`)
