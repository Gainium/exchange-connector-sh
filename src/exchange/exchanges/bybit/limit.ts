// info https://bybit-exchange.github.io/docs/spot/v3/#t-ratelimits
//
// This limiter is inert: `lastRequestsTime` never moves, so no request ever
// waits and the usage is always 0. Do not repair it by half. Bybit's order
// limit is per account while this counts per server, and fixing only
// `lastRequestsTime` would make almost every request wait, because
// `addRequest` also stores a timestamp as the count. Orders refused for the
// account's rate are handled in `orderRateRetry.ts` (spec 086).
let requestsCount = 0
const lastRequestsTime = 0

const frame = 5500
const frameCount = 550

const addRequest = () => {
  const time = new Date().getTime()
  if (time - lastRequestsTime > frame) {
    requestsCount = 1
    requestsCount = time - (time % frame)
    return 0
  } else {
    requestsCount++
    if (requestsCount > frameCount) {
      return frame - (time % frame)
    }
    return 0
  }
}

const getUsage = () => {
  const time = +new Date()
  let requestsUsage = 1
  if (time - lastRequestsTime > frame) {
    requestsUsage = 0
  } else {
    requestsUsage = requestsCount / frameCount
  }
  return [{ type: 'requests', value: requestsUsage }]
}

export default {
  getUsage,
  addRequest,
}
