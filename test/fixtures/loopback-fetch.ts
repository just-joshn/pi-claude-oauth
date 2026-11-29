const fetch = globalThis.fetch
const origin = process.env.PI_TEST_ORIGIN

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.origin !== origin) throw new Error('Pi test only permits requests to its loopback server')
  return fetch(input, { ...init, redirect: 'error' })
}
