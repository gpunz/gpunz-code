import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test, vi } from "bun:test"

const store = new Map<string, unknown>()
mock.module("electron", () => ({
  app: { isPackaged: true, getVersion: () => "0.2.0", getLocale: () => "ru", getPath: () => "." },
  safeStorage: { isEncryptionAvailable: () => false },
}))
mock.module("../constants", () => ({ CHANNEL: "prod", FROM_STORE: false }))
mock.module("../store", () => ({
  getStore: () => ({
    get: (name: string) => store.get(name),
    set: (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === "string") return store.set(key, value)
      for (const [name, item] of Object.entries(key)) store.set(name, item)
    },
  }),
}))

const { clearPendingReports, describeError, ignorable, initReports, reportError, scrub, sendFeedback } = await import(
  "./reports"
)

describe("what a report may carry", () => {
  test("keys, tokens and e-mail addresses are masked", () => {
    const s = scrub(
      "GET https://7-21434.run.gpu.nz/v1/models?token=abcdef123456 Authorization: Bearer gnz_live_AAAABBBBCCCC user ivan@example.com",
      12_000,
      "/nowhere",
    )
    expect(s).not.toContain("abcdef123456")
    expect(s).not.toContain("AAAABBBBCCCC")
    expect(s).not.toContain("ivan@example.com")
  })

  test("the home folder and the name in it are gone, on every system", () => {
    expect(scrub("at f (C:\\Users\\Ivan Petrov\\AppData\\Local\\x.js:1:2)", 12_000, "C:\\Users\\Ivan Petrov")).toBe(
      "at f (~\\AppData\\Local\\x.js:1:2)",
    )
    expect(scrub("open C:/Users/Ivan Petrov/proj/a.ts", 12_000, "C:\\Users\\Ivan Petrov")).toBe("open ~/proj/a.ts")
    expect(scrub("ENOENT /home/masha/.config/x", 12_000, "/root")).toBe("ENOENT /home/~/.config/x")
    expect(scrub("ENOENT /Users/masha/Library/x", 12_000, "/root")).toBe("ENOENT /Users/~/Library/x")
  })

  test("a long text is clipped", () => {
    expect(scrub("x".repeat(300), 100, "/nowhere").length).toBeLessThan(140)
  })
})

describe("what is worth a report", () => {
  test("the network being away is not a bug", () => {
    expect(ignorable("TypeError: fetch failed")).toBe(true)
    expect(ignorable("Error: net::ERR_INTERNET_DISCONNECTED")).toBe(true)
    expect(ignorable("Error: getaddrinfo ENOTFOUND gpu.nz")).toBe(true)
    expect(ignorable("ResizeObserver loop completed with undelivered notifications.")).toBe(true)
    expect(ignorable("TypeError: Cannot read properties of undefined (reading 'phase')")).toBe(false)
  })

  test("anything thrown is described", () => {
    expect(describeError(new TypeError("boom")).message).toBe("TypeError: boom")
    expect(describeError(new Error("plain")).message).toBe("Error: plain")
    expect(describeError("text")).toEqual({ message: "text", stack: "" })
    expect(describeError({ message: "m", stack: "s" })).toEqual({ message: "m", stack: "s" })
    expect(describeError({ a: 1 }).message).toBe('{"a":1}')
  })
})

describe("delivery", () => {
  const feedback = { kind: "bug", message: "window closed", email: null, diagnostics: null } as const
  const accepted = (n: number) => Response.json({ accepted: n }, { status: 202 })
  const flush = async (ms = 4_000) => {
    vi.advanceTimersByTime(ms)
    await new Promise<void>((resolve) => process.nextTick(resolve))
  }
  const previous = process.env.GPUNZ_REPORTS
  const restart = () => initReports({ log: () => {} })
  const disable = () => {
    store.set("settings", { errorReports: false })
    clearPendingReports()
  }
  beforeEach(() => {
    vi.useFakeTimers()
    setSystemTime(new Date("2026-01-03T12:00:00Z"))
    delete process.env.GPUNZ_REPORTS
    store.clear()
    store.set("pending", [])
    restart()
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.GPUNZ_REPORTS
    else process.env.GPUNZ_REPORTS = previous
    vi.useRealTimers()
    setSystemTime()
    vi.restoreAllMocks()
  })

  test("a slow upload cannot send the same error twice or consume a later one", async () => {
    const first = Promise.withResolvers<Response>()
    const post = spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(accepted(1))
    reportError("main", "slow", "first")
    await flush()
    reportError("main", "slow", "second")
    await flush()
    const inFlight = post.mock.calls.length
    first.resolve(accepted(1))
    await flush(0)
    await flush()
    expect(inFlight).toBe(1)
    const batches = post.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).events)
    expect(batches.map((batch) => batch.map((e: { message: string }) => e.message))).toEqual([["first"], ["second"]])
    expect(store.get("pending")).toEqual([])
  })

  test("a cut-off body or a proxy page cannot acknowledge a report", async () => {
    const broken = new Response(new ReadableStream({ start: (ctrl) => ctrl.error(new Error("cut off")) }), {
      status: 202,
    })
    const post = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(new Response("<html>maintenance</html>"))
      .mockResolvedValueOnce(Response.json({}, { status: 202 }))
      .mockResolvedValue(accepted(1))
    reportError("renderer", "network", "unacknowledged")
    await flush()
    const pending = store.get("pending")
    await flush(60_000)
    await flush(120_000)
    await flush(180_000)
    expect(pending).toHaveLength(1)
    expect(post).toHaveBeenCalledTimes(4)
    expect(new Set(post.mock.calls.map((call) => call[1]?.body)).size).toBe(1)
    expect(store.get("pending")).toEqual([])
  })

  test("a batch respects the encoded body limit even for multibyte stacks", async () => {
    const post = spyOn(globalThis, "fetch").mockImplementation(async (_, init) =>
      accepted(JSON.parse(String(init?.body)).events.length),
    )
    for (let i = 0; i < 10; i++) reportError("main", "large", { message: String(i), stack: "文".repeat(12_000) })
    await flush()
    await flush()
    const bodies = post.mock.calls.map((call) => String(call[1]?.body))
    expect(bodies.every((body) => Buffer.byteLength(body) <= 256 * 1024)).toBe(true)
    expect(bodies.flatMap((body) => JSON.parse(body).events)).toHaveLength(10)
    expect(store.get("pending")).toEqual([])
  })

  test("a partial acceptance does not replay the already accepted errors", async () => {
    const post = spyOn(globalThis, "fetch").mockResolvedValue(accepted(1))
    reportError("main", "partial", "one")
    reportError("main", "partial", "two")
    await flush()
    await flush(60_000)
    expect(post).toHaveBeenCalledTimes(1)
    expect(store.get("pending")).toEqual([])
  })

  test("a busy service gets three retries and pending errors survive until the next start", async () => {
    const post = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}, { status: 503 }))
    reportError("main", "busy", "once")
    reportError("main", "busy", "once")
    for (const ms of [4_000, 60_000, 120_000, 180_000, 300_000]) await flush(ms)
    expect(post).toHaveBeenCalledTimes(4)
    expect(store.get("pending")).toHaveLength(1)
    post.mockResolvedValue(accepted(1))
    restart()
    await flush(20_000)
    expect(store.get("pending")).toEqual([])
  })

  test("a failed pending-file write does not interrupt delivery", async () => {
    const post = spyOn(globalThis, "fetch").mockResolvedValue(accepted(1))
    const put = store.set.bind(store)
    spyOn(store, "set").mockImplementation((key, value) => {
      if (key === "pending") throw new Error("storage full")
      return put(key, value)
    })
    reportError("main", "storage", "in memory")
    await flush()
    await flush(60_000)
    expect(post).toHaveBeenCalledTimes(1)
  })

  test("turning off reports before dispatch also discards pending errors", async () => {
    const post = spyOn(globalThis, "fetch").mockResolvedValue(accepted(1))
    reportError("main", "disabled", "queued")
    expect(store.get("pending")).toHaveLength(1)
    store.set("settings", { errorReports: false })
    reportError("main", "disabled", "ignored")
    await flush()
    expect(post).not.toHaveBeenCalled()
    expect(store.get("pending")).toEqual([])
  })

  test("a restart retains 11 distinct events and delivers batches of ten and one", async () => {
    const post = spyOn(globalThis, "fetch").mockResolvedValueOnce(accepted(10)).mockResolvedValue(accepted(1))
    for (let i = 0; i < 11; i++) reportError("main", "restart", String(i))
    expect(store.get("pending")).toHaveLength(11)
    restart()
    await flush(20_000)
    await flush()
    const batches = post.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).events)
    expect(batches.map((batch) => batch.length)).toEqual([10, 1])
    expect(new Set(batches.flat().map((e) => e.message)).size).toBe(11)
    expect(store.get("pending")).toEqual([])
  })

  test("disabled or expired pending reports are cleared at startup", async () => {
    const post = spyOn(globalThis, "fetch").mockResolvedValue(accepted(1))
    reportError("main", "startup", "old")
    store.set("settings", { errorReports: false })
    restart()
    expect(store.get("pending")).toEqual([])
    store.set("settings", { errorReports: true })
    store.set("sent", { day: "2001-01-01", n: 1 })
    store.set("pending", [{ message: "expired" }])
    restart()
    expect(store.get("pending")).toEqual([])
    await flush(30_000)
    expect(post).not.toHaveBeenCalled()
  })

  test("the previous UTC day's backlog expires even while the app stays open", async () => {
    setSystemTime(new Date("2026-01-03T23:59:58Z"))
    const post = spyOn(globalThis, "fetch").mockResolvedValue(accepted(1))
    reportError("main", "midnight", "yesterday")
    await flush()
    expect(store.get("pending")).toEqual([])
    expect(post).not.toHaveBeenCalled()
    reportError("main", "midnight", "today")
    await flush()
    expect(post).toHaveBeenCalledTimes(1)
    expect(store.get("sent")).toEqual({ day: "2026-01-04", n: 1 })
  })

  test("turning reports off and back on after four failures cannot replay old errors", async () => {
    const post = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}, { status: 503 }))
    reportError("main", "backoff", "old")
    for (const ms of [4_000, 60_000, 120_000, 180_000]) await flush(ms)
    expect(post).toHaveBeenCalledTimes(4)
    disable()
    expect(store.get("pending")).toEqual([])
    store.set("settings", { errorReports: true })
    post.mockResolvedValue(accepted(1))
    reportError("main", "backoff", "new")
    await flush()
    expect(JSON.parse(String(post.mock.calls[4][1]?.body)).events).toMatchObject([{ message: "new" }])
    expect(store.get("pending")).toEqual([])
  })

  test("disabling reports cancels a scheduled retry immediately", async () => {
    const post = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}, { status: 503 }))
    reportError("main", "retry", "retry later")
    await flush()
    disable()
    expect(store.get("pending")).toEqual([])
    await flush(120_000)
    expect(post).toHaveBeenCalledTimes(1)
  })

  test("a late receipt from before opt-out cannot remove a new event", async () => {
    const first = Promise.withResolvers<Response>()
    const post = spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(accepted(1))
    reportError("main", "flight", "old")
    await flush()
    disable()
    store.set("settings", { errorReports: true })
    reportError("main", "flight", "new")
    first.resolve(accepted(1))
    await flush(0)
    expect(store.get("pending")).toMatchObject([{ message: "new" }])
    await flush()
    expect(post).toHaveBeenCalledTimes(2)
    expect(store.get("pending")).toEqual([])
  })

  test("a full disk still allows delivery within the remaining daily limit", async () => {
    store.set("install", "00000000-0000-0000-0000-000000000001")
    store.set("sent", { day: new Date().toISOString().slice(0, 10), n: 23 })
    restart()
    const post = spyOn(globalThis, "fetch").mockResolvedValue(accepted(2))
    const writes = spyOn(store, "set").mockImplementation(() => {
      throw new Error("storage full")
    })
    for (let i = 0; i < 3; i++) reportError("main", "full", String(i))
    writes.mockRestore()
    await flush()
    reportError("main", "full", "after recovery")
    await flush()
    expect(post).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(post.mock.calls[0][1]?.body)).events).toHaveLength(2)
    expect(store.get("sent")).toMatchObject({ n: 25 })
  })

  test("feedback needs a real receipt and never retries a malformed reply", async () => {
    const post = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({}, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ id: "wrong" }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ id: "F6" }))
      .mockResolvedValue(Response.json({ id: "F7" }, { status: 201 }))
    expect(await sendFeedback(feedback, null)).toEqual({ ok: false, reason: "network" })
    expect(post).toHaveBeenCalledTimes(1)
    expect(await sendFeedback(feedback, null)).toEqual({ ok: false, reason: "network" })
    expect(await sendFeedback(feedback, null)).toEqual({ ok: false, reason: "network" })
    expect(await sendFeedback(feedback, null)).toEqual({ ok: true, id: "F7" })
  })

  test("feedback does not reject the IPC call if installation metadata cannot be saved", async () => {
    const post = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id: "F7" }, { status: 201 }))
    spyOn(store, "set").mockImplementation(() => {
      throw new Error("storage full")
    })
    expect(await sendFeedback(feedback, null)).toEqual({ ok: false, reason: "network" })
    expect(post).not.toHaveBeenCalled()
  })

  test("feedback can still be submitted anonymously after a 401 with no diagnostics attached", async () => {
    const post = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValue(Response.json({ id: "F8" }, { status: 201 }))
    expect(await sendFeedback(feedback, "fixture")).toEqual({ ok: true, id: "F8" })
    expect(post.mock.calls.map((call) => new Headers(call[1]?.headers).has("authorization"))).toEqual([true, false])
    expect(JSON.parse(String(post.mock.calls[1][1]?.body)).diagnostics).toBeNull()
  })
})
