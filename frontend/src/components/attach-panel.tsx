import { useCallback, useEffect, useState } from "react"
import { RunLink, type RunLinkView } from "@neon"

import { api } from "@/lib/api"

const POLL_MS = 5000

/**
 * Attach (NEON RunLink): hv has no run of its own. Attached to a DAQ, every crate
 * is snapshotted when that DAQ's run starts and when it ends ("run N start/end").
 */
export function AttachPanel({ control }: { control: boolean }) {
  const [view, setView] = useState<RunLinkView | null>(null)
  const [peers, setPeers] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const read = useCallback(() => void api.runLink().then(setView).catch(() => undefined), [])
  useEffect(() => {
    read()
    void api.runPeers().then(setPeers).catch(() => undefined)
    const timer = setInterval(read, POLL_MS)
    return () => clearInterval(timer)
  }, [read])
  const attach = (leader: string) =>
    void api.attach(leader).then(
      (next) => (setView(next), setError(null)),
      (err: Error) => setError(err.message),
    )
  return <RunLink runs={false} view={view} peers={peers} control={control} error={error} onAttach={attach} onDetach={() => attach("")} />
}
