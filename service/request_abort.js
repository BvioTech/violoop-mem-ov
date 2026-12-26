// IncomingMessage.close also fires after a successful body read. Only abort
// upstream work on a premature response close or an aborted request body.
function requestAbort(req, res) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const close = () => { if (!res.writableFinished) abort() }
  req.once('aborted', abort)
  res.once('close', close)
  if (req.aborted || res.destroyed && !res.writableFinished) abort()
  return { signal: controller.signal, dispose() {
    req.off('aborted', abort)
    res.off('close', close)
  } }
}

module.exports = { requestAbort }
