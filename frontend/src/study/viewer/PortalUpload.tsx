// The session page's link to the study portal: asks the portal whether it has
// this session and, if not, offers to upload it (backend: routes/study.py).

import { useCallback, useEffect, useState } from 'react'
import { getPortalStatus, uploadToPortal } from '../../api/study'

type State =
  | { kind: 'checking' }
  | { kind: 'none' } // no portal set up on this laptop: show nothing
  | { kind: 'there' }
  | { kind: 'missing' }
  | { kind: 'uploading' }
  | { kind: 'error'; message: string }

export default function PortalUpload({ id }: { id: string }) {
  const [state, setState] = useState<State>({ kind: 'checking' })

  const check = useCallback(() => {
    setState({ kind: 'checking' })
    getPortalStatus(id)
      .then((s) => {
        if (!s.configured) setState({ kind: 'none' })
        else if (s.uploaded === null) setState({ kind: 'error', message: s.error ?? "the portal can't say" })
        else setState({ kind: s.uploaded ? 'there' : 'missing' })
      })
      .catch(() => setState({ kind: 'error', message: "CORAL's server didn't answer" }))
  }, [id])

  useEffect(check, [check])

  const upload = () => {
    setState({ kind: 'uploading' })
    uploadToPortal(id)
      .then(check)
      .catch((e: Error) => setState({ kind: 'error', message: `not uploaded: ${e.message}` }))
  }

  switch (state.kind) {
    case 'none':
      return null
    case 'checking':
      return <span className="sl-saved">Checking the portal…</span>
    case 'there':
      return <span className="sl-saved">✓ On the portal</span>
    case 'missing':
      return <button className="sl-btn" onClick={upload}>⬆ Upload to portal</button>
    case 'uploading':
      return <button className="sl-btn" disabled>Uploading…</button>
    case 'error':
      return (
        <span className="sl-saved failed">
          Portal: {state.message}{' '}
          <button className="sl-btn small" onClick={check}>Try again</button>
        </span>
      )
  }
}
