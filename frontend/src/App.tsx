import { useCallback, useEffect, useMemo, useState } from "react"
import { Button, Checkbox, Group, NumberInput, Text, TextInput, Tooltip } from "@mantine/core"
import { Brand, Choice, Hold, NoticeLine, Screen, Spacer, Tabs, Tag, ThemeSwitch, type TabItem } from "@neon"
import { AttachPanel } from "@/components/attach-panel"
import { notifications } from "@mantine/notifications"
import { Camera, Check, ClipboardCopy, Download, List } from "lucide-react"

import { BoardTable } from "@/components/board-table"
import { ColumnPicker } from "@/components/column-picker"
import { HistoryPanel } from "@/components/history-panel"
import { ApiError, api } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { CORE_PARAMS, allParams } from "@/lib/columns"
import { diffSnapshots } from "@/lib/diff"
import type { RowFilter } from "@/lib/filter"
import { ago, stampTime } from "@/lib/format"
import { snapshotText } from "@/lib/report"
import type { Crate, Day, Me, Snapshot, SnapshotSummary } from "@/lib/types"

const COLUMN_KEY = "hv.columns"

/** Remembered per browser: which columns this operator works with. */
function loadColumns(): string[] | null {
  try {
    const raw = window.localStorage.getItem(COLUMN_KEY)
    return raw ? (JSON.parse(raw) as string[]) : null
  } catch {
    // Private window, or storage turned off. The default set is fine.
    return null
  }
}

function saveColumns(chosen: Set<string>): void {
  try {
    window.localStorage.setItem(COLUMN_KEY, JSON.stringify([...chosen]))
  } catch {
    /* nothing to do: the choice just will not survive a reload */
  }
}

/** Remembered per browser: a controller who chose to just watch stays watching. */
const MODE_KEY = "hv.mode"
type Mode = "control" | "monitor"
/** A portal role change reaches the page within this. */
const ME_INTERVAL = 30000

/**
 * One service, two modes. Control reads a crate on demand (Snapshot) and sets
 * what is kept and shown (archive timer, live wall); monitoring reads the
 * archive and compares. Who may control is the server's call (/api/me,
 * enforced on every write); anyone who may can step down to Monitor.
 */
export default function App() {
  const [me, setMe] = useState<Me | null>(null)
  const [chosenMode, setChosenMode] = useState<Mode>(() => {
    try {
      return window.localStorage.getItem(MODE_KEY) === "monitor" ? "monitor" : "control"
    } catch {
      return "control"
    }
  })
  const mayControl = me?.control ?? false
  const control = mayControl && chosenMode === "control"
  useEffect(() => {
    const ask = () => api.me().then(setMe).catch(() => undefined)
    ask()
    const timer = setInterval(ask, ME_INTERVAL)
    return () => clearInterval(timer)
  }, [])
  const chooseMode = (next: Mode) => {
    setChosenMode(next)
    try {
      window.localStorage.setItem(MODE_KEY, next)
    } catch {
      /* it just will not be remembered */
    }
  }

  const [crates, setCrates] = useState<Crate[]>([])
  const [crateId, setCrateId] = useState<string | null>(null)

  const [current, setCurrent] = useState<Snapshot | null>(null)
  const [baseline, setBaseline] = useState<Snapshot | null>(null)
  /** null means "the snapshot taken just before this one", followed automatically. */
  const [pinnedBaseline, setPinnedBaseline] = useState<string | null>(null)

  const [history, setHistory] = useState<SnapshotSummary[]>([])
  const [days, setDays] = useState<Day[]>([])
  const [day, setDay] = useState<string | null>(null)

  const [chosen, setChosen] = useState<Set<string>>(() => new Set(loadColumns() ?? CORE_PARAMS))
  const [filter, setFilter] = useState<RowFilter>({
    text: "",
    changedOnly: false,
    poweredOnly: false,
    faultsOnly: false,
  })

  /** What the portal's live wall shows for the crate on screen. */
  const [livePicks, setLivePicks] = useState<{ slot: number; channel: number; name: string }[]>([])
  const [liveSummary, setLiveSummary] = useState(true)
  const [archiveMin, setArchiveMin] = useState(10)

  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)

  const fail = useCallback((err: unknown, what: string) => {
    const message = err instanceof ApiError ? err.message : String(err)
    setError(`${what}: ${message}`)
    notifications.show({ color: "red", title: what, message })
  }, [])

  // -- loading ------------------------------------------------------------

  useEffect(() => {
    api
      .crates()
      .then((found) => {
        setCrates(found)
        setCrateId((chosenId) => chosenId ?? found[0]?.id ?? null)
      })
      .catch((err) => fail(err, "Could not list the crates"))
  }, [fail])

  const refreshHistory = useCallback(
    async (id: string, forDay: string | null) => {
      const [entries, dayList] = await Promise.all([
        api.history(id, forDay ? { day: forDay } : {}),
        api.days(id),
      ])
      setHistory(entries)
      setDays(dayList)
      return entries
    },
    [],
  )

  /** The live picks on one board, as a set of channel numbers. */
  const liveOnBoard = useCallback(
    (slot: number) => new Set(livePicks.filter((pick) => pick.slot === slot).map((pick) => pick.channel)),
    [livePicks],
  )

  /** Put a channel on the portal's live wall, or take it off, and save.
   *  Config only: this never reads the crate. */
  const toggleLive = useCallback(
    (slot: number, channel: number) => {
      if (!crateId) return
      const on = livePicks.some((pick) => pick.slot === slot && pick.channel === channel)
      const next = on
        ? livePicks.filter((pick) => !(pick.slot === slot && pick.channel === channel))
        : [...livePicks, { slot, channel, name: "" }].sort((a, b) => a.slot - b.slot || a.channel - b.channel)
      setLivePicks(next)                                  // optimistic
      api
        .setLive(crateId, { channels: next })
        .then((saved) => {
          setLivePicks(saved.channels)
          setCrates((all) =>
            all.map((crate) => (crate.id === crateId ? { ...crate, live_channels: saved.channels } : crate)),
          )
        })
        .catch((err) => {
          setLivePicks(livePicks)                         // put it back
          fail(err, "Could not save the live channels")
        })
    },
    [crateId, livePicks],
  )

  /** Show or hide this crate's on/trip/alarm counts on the portal's live wall. */
  const toggleLiveSummary = useCallback(() => {
    if (!crateId) return
    const next = !liveSummary
    setLiveSummary(next)                                  // optimistic
    api
      .setLive(crateId, { summary: next })
      .then((saved) => {
        setLiveSummary(saved.summary)
        setCrates((all) =>
          all.map((crate) => (crate.id === crateId ? { ...crate, live_summary: saved.summary } : crate)),
        )
      })
      .catch((err) => {
        setLiveSummary(!next)
        fail(err, "Could not save the live summary")
      })
  }, [crateId, liveSummary])

  /** How often this crate is archived, in minutes; 0 keeps none on a timer.
   *  Saved on blur rather than per keystroke — every intermediate value of
   *  "120" is a real interval, and 1 would have the timer sweeping the crate
   *  (a login each time) while somebody was still typing. */
  const saveArchiveMin = useCallback(
    (minutes: number) => {
      if (!crateId) return
      api
        .setLive(crateId, { archive_interval_min: minutes })
        .then((saved) => {
          setArchiveMin(saved.archive_interval_min)
          setCrates((all) =>
            all.map((crate) =>
              crate.id === crateId
                ? { ...crate, archive_interval_min: saved.archive_interval_min }
                : crate,
            ),
          )
        })
        .catch((err) => fail(err, "Could not save the archive interval"))
    },
    [crateId],
  )

  // Switching crate resets everything that belongs to the old one, then opens
  // its most recent snapshot so the page is never blank when there is history.
  useEffect(() => {
    if (!crateId) return
    let cancelled = false
    setCurrent(null)
    setBaseline(null)
    setPinnedBaseline(null)
    setDay(null)
    setError(null)
    const chosen = crates.find((crate) => crate.id === crateId)
    setLivePicks(chosen?.live_channels ?? [])
    setLiveSummary(chosen?.live_summary ?? true)
    setArchiveMin(chosen?.archive_interval_min ?? 10)

    refreshHistory(crateId, null)
      .then(async (entries) => {
        if (cancelled || entries.length === 0) return
        const latest = await api.snapshot(crateId, entries[0].id)
        if (!cancelled) setCurrent(latest)
      })
      .catch((err) => {
        if (!cancelled) fail(err, "Could not read the archive")
      })

    return () => {
      cancelled = true
    }
  }, [crateId, refreshHistory, fail])

  // The day filter only changes which snapshots are listed, not which is open.
  useEffect(() => {
    if (!crateId) return
    let cancelled = false
    api
      .history(crateId, day ? { day } : {})
      .then((entries) => {
        if (!cancelled) setHistory(entries)
      })
      .catch((err) => {
        if (!cancelled) fail(err, "Could not list that day")
      })
    return () => {
      cancelled = true
    }
  }, [crateId, day, fail])

  /** Unless one is pinned, compare against whatever was taken just before. */
  const baselineId = useMemo(() => {
    if (pinnedBaseline) return pinnedBaseline
    if (!current) return null
    return history.find((entry) => entry.id < current.id)?.id ?? null
  }, [pinnedBaseline, current, history])

  useEffect(() => {
    if (!crateId || !baselineId) {
      setBaseline(null)
      return
    }
    if (baseline?.id === baselineId) return
    let cancelled = false
    api
      .snapshot(crateId, baselineId)
      .then((snapshot) => {
        if (!cancelled) setBaseline(snapshot)
      })
      .catch(() => {
        // A baseline that will not load is not worth an alert; the table just
        // shows no comparison.
        if (!cancelled) setBaseline(null)
      })
    return () => {
      cancelled = true
    }
  }, [crateId, baselineId, baseline?.id])

  // -- actions ------------------------------------------------------------

  const takeSnapshot = useCallback(async () => {
    if (!crateId || busy) return
    setBusy(true)
    setError(null)
    try {
      const snapshot = await api.takeSnapshot(crateId)
      setCurrent(snapshot)
      // Follow the live edge again: a new reading is compared with the one
      // before it, not with whatever was pinned an hour ago.
      setPinnedBaseline(null)
      setDay(null)
      await refreshHistory(crateId, null)
    } catch (err) {
      fail(err, "Snapshot failed")
    } finally {
      setBusy(false)
    }
  }, [crateId, busy, refreshHistory, fail])

  const openSnapshot = useCallback(
    async (id: string) => {
      if (!crateId) return
      try {
        setCurrent(await api.snapshot(crateId, id))
        setError(null)
      } catch (err) {
        fail(err, "Could not open that snapshot")
      }
    },
    [crateId, fail],
  )

  // R takes a snapshot, the way F5 would if F5 were free.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA"
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === "r" || event.key === "R") {
        event.preventDefault()
        void takeSnapshot()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [takeSnapshot])

  // -- derived ------------------------------------------------------------

  const params = useMemo(() => allParams(current), [current])
  const changes = useMemo(() => diffSnapshots(current, baseline), [current, baseline])

  // A column the current boards do not have would be an unticked box the
  // operator cannot explain, so the picker only offers what is on screen.
  const activeColumns = useMemo(
    () => new Set(params.filter((spec) => chosen.has(spec.name)).map((spec) => spec.name)),
    [params, chosen],
  )

  const totals = useMemo(() => {
    if (!current) return null
    return {
      channels: current.boards.reduce((sum, board) => sum + board.channels, 0),
      powered: current.boards.reduce((sum, board) => sum + board.powered, 0),
      faults: current.boards.reduce((sum, board) => sum + board.faults, 0),
    }
  }, [current])

  const setColumns = (next: Set<string>) => {
    setChosen(next)
    saveColumns(next)
  }

  /** The visible channels, as text, for the logbook. */
  const copyVisible = useCallback(async () => {
    if (!current) return
    const text = snapshotText(current, activeColumns, changes, filter)
    if (await copyText(text)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } else {
      notifications.show({ color: "red", message: "Could not reach the clipboard." })
    }
  }, [current, activeColumns, changes, filter])

  const tabs: TabItem[] = crates.map((crate) => ({
    value: crate.id,
    label: crate.label,
    // The open snapshot's counts under its crate's name.
    ...(crate.id === crateId && totals
      ? { state: `${totals.powered} on${totals.faults ? ` · ${totals.faults} fault` : ""}`, tone: totals.faults ? ("alarm" as const) : ("ok" as const) }
      : {}),
  }))

  return (
    <Screen
      top={
        <>
          {/* Monitoring is stated, not implied by missing buttons. */}
          <Brand name="HV" readOnly={!control} />
          <Tabs items={tabs} value={crateId ?? ""} onChange={setCrateId} />
          <Spacer />
          {mayControl ? (
            <Choice
              small
              options={[
                { value: "control", label: "Control" },
                { value: "monitor", label: "Monitor" },
              ]}
              value={control ? "control" : "monitor"}
              onChange={chooseMode}
            />
          ) : null}
          <ThemeSwitch />
        </>
      }
    >
    <div className="app">
      <div className="bar">
        {/* Anyone may read the crate now (Monitor too); the server checks sign-in. */}
        {
          <Button
            variant="default"
            onClick={() => void takeSnapshot()}
            loading={busy}
            disabled={!crateId}
            leftSection={<Camera size={13} />}
            title="Read the crate now (R)"
          >
            Snapshot
          </Button>
        }

        {/* Whether this crate's counts appear on the LILAK portal's live wall,
            and how often it is archived. Config only: neither reads the crate. */}
        {control ? (
          <Choice
            small
            value={liveSummary ? "on" : "off"}
            onChange={(v) => {
              if ((v === "on") !== liveSummary) toggleLiveSummary()
            }}
            options={[
              { value: "on", label: "live wall: on" },
              { value: "off", label: "off" },
            ]}
          />
        ) : (
          <Tag full label="LIVE WALL">{liveSummary ? "on" : "off"}</Tag>
        )}

        {control ? (
          <Tooltip
            label={
              archiveMin > 0
                ? `A snapshot is kept every ${archiveMin} min, reusing a reading the live wall already took where it can. 0 turns the timer off.`
                : "Nothing is kept on a timer — only what you snapshot by hand or what elog fills."
            }
          >
            <Group gap={6} wrap="nowrap">
              <Text size="xs" c="dimmed">
                archive every
              </Text>
              <NumberInput
                w={88}
                min={0}
                max={1440}
                step={1}
                disabled={!crateId}
                value={archiveMin}
                onChange={(value) => setArchiveMin(Number(value) || 0)}
                onBlur={() => saveArchiveMin(archiveMin)}
                suffix=" min"
              />
            </Group>
          </Tooltip>
        ) : (
          <Tag full label="ARCHIVE">{archiveMin > 0 ? `every ${archiveMin} min` : "off"}</Tag>
        )}

        {/* Which reading is open: fixed facts (rule 4), held widths (rule 5). */}
        <Tag full label="TAKEN">
          <Hold reserve={["8888-88-88 88:88:88", "no snapshot open"]}>
            {current ? stampTime(current.taken_at_local) : "no snapshot open"}
          </Hold>
        </Tag>
        {current ? (
          <span className="meta">
            {ago(current.taken_at)} · {current.elapsed_ms} ms · {current.boards.length} boards ·{" "}
            {totals?.channels} ch
          </span>
        ) : null}

        <span className="spacer" />

        {current ? (
          <Button
            variant="default"
            onClick={() => void copyVisible()}
            leftSection={copied ? <Check size={13} /> : <ClipboardCopy size={13} />}
            title="Copy the channels on screen as text"
          >
            {copied ? "Copied" : "Copy"}
          </Button>
        ) : null}

        {current && crateId ? (
          <Button
            component="a"
            href={api.csvUrl(crateId, current.id)}
            variant="default"
            leftSection={<Download size={13} />}
            title="Download this snapshot as CSV"
          >
            CSV
          </Button>
        ) : null}

        <Button
          variant="default"
          onClick={() => setHistoryOpen((open) => !open)}
          leftSection={<List size={13} />}
          hiddenFrom="sm"
        >
          History
        </Button>
      </div>

      <div className="bar">
        <TextInput
          aria-label="Filter channels"
          placeholder="filter by name or channel"
          value={filter.text}
          onChange={(event) => setFilter({ ...filter, text: event.currentTarget.value })}
          // Lit while it filters, so a short list says why (NEON .set).
          classNames={{ input: filter.text ? "set" : undefined }}
          w={220}
        />

        <ColumnPicker params={params} chosen={activeColumns} onChange={setColumns} />

        <Group gap="md">
          <Checkbox
            label="on only"
            checked={filter.poweredOnly}
            onChange={(event) => setFilter({ ...filter, poweredOnly: event.currentTarget.checked })}
          />
          <Checkbox
            label="faults only"
            checked={filter.faultsOnly}
            onChange={(event) => setFilter({ ...filter, faultsOnly: event.currentTarget.checked })}
          />
          <Checkbox
            label="changed only"
            checked={filter.changedOnly}
            disabled={!baseline}
            onChange={(event) => setFilter({ ...filter, changedOnly: event.currentTarget.checked })}
          />
        </Group>

        <span className="spacer" />

        {baseline ? (
          <>
            <span className="meta">
              vs {stampTime(baseline.taken_at_local)} · {changes.size} changed
              {pinnedBaseline ? " · pinned" : ""}
            </span>
            {pinnedBaseline ? (
              <Button variant="default" onClick={() => setPinnedBaseline(null)}>
                Unpin
              </Button>
            ) : null}
          </>
        ) : (
          <span className="meta">nothing to compare against yet</span>
        )}
      </div>

      {/* Always there (NEON rule 5): a failure fills it instead of pushing the tables. */}
      <div className="hv-noticeline">
        <NoticeLine tone={error ? "alarm" : null}>{error ?? "No errors"}</NoticeLine>
      </div>

      <div className="body">
        <HistoryPanel
          entries={history}
          days={days}
          day={day}
          currentId={current?.id ?? null}
          baselineId={baseline?.id ?? null}
          open={historyOpen}
          onSelectDay={setDay}
          onOpen={(id) => {
            setHistoryOpen(false)
            void openSnapshot(id)
          }}
          onCompare={(id) => setPinnedBaseline(id === pinnedBaseline ? null : id)}
        />

        <main className="main">
          {current ? (
            <>
              {current.errors.map((entry) => (
                <div key={entry.slot} className="notice">
                  slot {entry.slot}: {entry.error}
                </div>
              ))}
              {current.boards.map((board) => (
                <BoardTable
                  key={board.slot}
                  board={board}
                  chosen={activeColumns}
                  changes={changes}
                  filter={filter}
                  live={liveOnBoard(board.slot)}
                  onLive={control ? toggleLive : undefined}
                />
              ))}
            </>
          ) : (
            <div className="empty">
              {crateId
                ? "Press Snapshot to read the crate, or pick an earlier one from the list."
                : "No crates configured — see backend/data/crates.json."}
            </div>
          )}
          <AttachPanel control={control} />
        </main>
      </div>
    </div>
    </Screen>
  )
}
