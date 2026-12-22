/**
 * Unified Card Collector (Lumina + custom JSON / Rimichan)
 *
 * Output layout:
 *   <out>/<source>/json/<id>.json
 *   <out>/<source>/media/<id>.<real-ext>   (.png / .jpg / .gif / .webp / .webm / .mp4)
 *   <out>/<source>/_failed.json
 *
 * Usage:
 *   node collect_cards.js --source lumina --limit 10
 *   node collect_cards.js --source lumina --start-page 1 --max-pages 5 --concurrency 3
 *   node collect_cards.js --source rimichan --input rimichan_cards.json
 *
 * Options:
 *   --source <name>       lumina | rimichan | custom (default: lumina)
 *   --input <file.json>   Array of card objects (required for rimichan/custom)
 *   --out <dir>           Output root folder (default: ./dataset)
 *   --start-page <n>      Lumina API start page (default: 1)
 *   --max-pages <n>       Lumina API max pages, 0 = all (default: 0)
 *   --limit <n>           Stop after downloading N new cards, 0 = unlimited (default: 0)
 *   --concurrency <n>     Parallel downloads 1-6 (default: 3)
 *   --delay <ms>          Delay between cards per worker (default: 150)
 *   --skip-existing       Skip cards that already have json + valid media (default: true)
 */

const fs = require("fs")
const path = require("path")
const { execFileSync } = require("child_process")

const args = process.argv.slice(2)
function getArg(flag, defaultValue) {
    const idx = args.indexOf(flag)
    if (idx !== -1 && args[idx + 1] !== undefined) {
        const val = args[idx + 1]
        const num = parseInt(val, 10)
        return isNaN(num) || String(num) !== val ? val : num
    }
    return defaultValue
}

const SOURCE = String(getArg("--source", "lumina")).toLowerCase()
const INPUT_FILE = getArg("--input", null)
const OUT_ROOT = path.resolve(__dirname, String(getArg("--out", "dataset")))
const START_PAGE = Math.max(1, Number(getArg("--start-page", 1)))
const MAX_PAGES = Math.max(0, Number(getArg("--max-pages", 0)))
const LIMIT = Math.max(0, Number(getArg("--limit", 0)))
const CONCURRENCY = Math.max(1, Math.min(6, Number(getArg("--concurrency", 3))))
const DELAY_MS = Math.max(0, Number(getArg("--delay", 150)))

const SOURCE_DIR = path.join(OUT_ROOT, SOURCE)
const JSON_DIR = path.join(SOURCE_DIR, "json")
const MEDIA_DIR = path.join(SOURCE_DIR, "media")
const FAILED_FILE = path.join(SOURCE_DIR, "_failed.json")

const HEADERS = {
    "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Accept: "image/avif,image/webp,image/apng,image/*,video/*,*/*;q=0.8"
}

const VALID_EXTS = [".png", ".jpg", ".gif", ".webp", ".webm", ".mp4"]
const sleep = ms => new Promise(r => setTimeout(r, ms))
let shouldStop = false

process.on("SIGINT", () => {
    if (!shouldStop) {
        shouldStop = true
        console.log("\n🛑 Stopping after current downloads...")
    }
})

// Sanitize card ID for safe filenames
function safeId(id) {
    return String(id || "")
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, "_")
}

// Detect real file extension from magic bytes (never trust URL extension)
function sniffExt(buf) {
    if (!buf || buf.length < 12) return null
    const ascii = (a, b) => buf.toString("latin1", a, b)
    if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return ".gif"
    if (
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
    ) {
        return ".png"
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg"
    if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return ".webp"
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return ".webm"
    if (ascii(4, 8) === "ftyp") return ".mp4"
    return null
}

function hasBadContentType(ct) {
    const t = (ct || "").toLowerCase()
    return (
        t.includes("text/html") ||
        t.includes("text/plain") ||
        t.includes("application/json") ||
        t.includes("application/xml")
    )
}

// Validate downloaded media buffer before saving to disk
function validateBuffer(buf, ext, tmpFileForProbe) {
    if (!buf || buf.length < 100) {
        return { ok: false, reason: `file too small (${buf ? buf.length : 0} bytes)` }
    }
    if (!ext) {
        return { ok: false, reason: "unknown/invalid file header (not image or video)" }
    }
    // Verify video files with ffprobe if available
    if (ext === ".webm" || ext === ".mp4" || ext === ".gif") {
        try {
            const out = execFileSync(
                "ffprobe",
                ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", tmpFileForProbe],
                { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }
            )
            const info = JSON.parse(out)
            const vStreams = (info.streams || []).filter(s => s.codec_type === "video")
            if (!vStreams.length) {
                return { ok: false, reason: "no video stream found" }
            }
            if (ext === ".gif") {
                const nb = vStreams[0].nb_frames ? parseInt(vStreams[0].nb_frames, 10) : null
                if (nb === 1) {
                    return { ok: false, reason: "single-frame static GIF (not animated)" }
                }
            }
        } catch (err) {
            if (err.code === "ENOENT") {
                // ffprobe not installed — rely on magic-byte check
                return { ok: true }
            }
            const msg = (err.stderr || err.message || "").toString().trim().split("\n")[0]
            return { ok: false, reason: `ffprobe failed: ${msg}` }
        }
    }
    return { ok: true }
}

function alreadyDownloaded(id) {
    const jsonPath = path.join(JSON_DIR, `${id}.json`)
    if (!fs.existsSync(jsonPath)) return false
    for (const ext of VALID_EXTS) {
        const p = path.join(MEDIA_DIR, `${id}${ext}`)
        if (fs.existsSync(p) && fs.statSync(p).size >= 100) return true
    }
    return false
}

// Convert a Lumina API card object into the exact requested schema
function normalizeLuminaCard(c) {
    const id = safeId(c.cardCatalogId ?? c.id)
    const origin = "https://luminabot.net"
    const toAbs = u => (!u ? null : /^https?:\/\//i.test(u) ? u : `${origin}${u.startsWith("/") ? "" : "/"}${u}`)

    // Prefer animated media when available
    const preferredUrl =
        (c.animated && (toAbs(c.webmUrl) || toAbs(c.videoUrl) || toAbs(c.mp4Url) || toAbs(c.webpUrl))) ||
        toAbs(c.imageUrl) ||
        toAbs(c.image)

    const descParts = [
        c.series ? `${c.series}` : null,
        c.banner ? `${c.banner}` : null,
        c.imageNumber != null ? `#${c.imageNumber}` : null,
        c.credits ? `${c.credits}` : null
    ].filter(Boolean)

    return {
        name: c.character || c.displayName || "Unknown",
        id,
        tier: c.rarity || "Unknown",
        image: preferredUrl || "",
        url: `${origin}/cards`,
        makers: c.designedBy || "Unknown",
        description: descParts.join(" • ")
    }
}

// Keep user-supplied Rimichan/custom cards in the exact requested schema
function normalizeCustomCard(c) {
    return {
        name: c.name || "Unknown",
        id: safeId(c.id),
        tier: c.tier != null ? String(c.tier) : "Unknown",
        image: c.image || "",
        url: c.url || "",
        makers: c.makers || "Unknown",
        description: c.description || ""
    }
}

async function fetchJsonWithRetry(url, retries = 3) {
    let lastErr
    for (let i = 0; i <= retries; i++) {
        try {
            const res = await fetch(url, { headers: { ...HEADERS, Accept: "application/json" } })
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
            return await res.json()
        } catch (err) {
            lastErr = err
            if (i < retries) await sleep(1000 * (i + 1))
        }
    }
    throw lastErr
}

async function downloadAndValidate(card) {
    if (!card.id) throw new Error("missing card id")
    if (!card.image) throw new Error("missing image URL")

    const res = await fetch(card.image, { headers: HEADERS })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${card.image}`)
    const ct = res.headers.get("content-type")
    if (hasBadContentType(ct)) {
        throw new Error(`bad content-type: ${ct}`)
    }

    const buf = Buffer.from(await res.arrayBuffer())
    const ext = sniffExt(buf)
    if (!ext) {
        throw new Error(`invalid file signature (${ct || "unknown"}, ${buf.length} bytes)`)
    }

    const finalMediaPath = path.join(MEDIA_DIR, `${card.id}${ext}`)
    const tmpPath = `${finalMediaPath}.part`
    fs.writeFileSync(tmpPath, buf)

    try {
        const check = validateBuffer(buf, ext, tmpPath)
        if (!check.ok) {
            fs.unlinkSync(tmpPath)
            throw new Error(check.reason)
        }
        fs.renameSync(tmpPath, finalMediaPath)
    } catch (err) {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
        throw err
    }

    // Save JSON only after media is validated & saved
    const jsonPath = path.join(JSON_DIR, `${card.id}.json`)
    fs.writeFileSync(jsonPath, JSON.stringify(card, null, 2))
    return path.basename(finalMediaPath)
}

async function processBatch(cards, state) {
    let idx = 0
    async function worker() {
        while (!shouldStop && idx < cards.length) {
            if (LIMIT > 0 && state.ok >= LIMIT) break
            const card = cards[idx++]
            if (!card.id || alreadyDownloaded(card.id)) {
                state.skipped++
                continue
            }
            if (LIMIT > 0 && state.inFlight + state.ok >= LIMIT) break
            state.inFlight++
            try {
                const fileName = await downloadAndValidate(card)
                state.ok++
                console.log(`[ok:${state.ok} skip:${state.skipped} fail:${state.fail}] ✅ ${fileName} + ${card.id}.json`)
            } catch (err) {
                state.fail++
                state.failed.push({ id: card.id, image: card.image, error: err.message })
                console.log(`[ok:${state.ok} skip:${state.skipped} fail:${state.fail}] ❌ ${card.id}: ${err.message}`)
            } finally {
                state.inFlight--
            }
            if (DELAY_MS) await sleep(DELAY_MS)
        }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker))
}

async function main() {
    fs.mkdirSync(JSON_DIR, { recursive: true })
    fs.mkdirSync(MEDIA_DIR, { recursive: true })

    console.log(`📦 Source      : ${SOURCE}`)
    console.log(`📂 Output      : ${SOURCE_DIR}`)
    console.log(`⚙️  Concurrency : ${CONCURRENCY}, delay: ${DELAY_MS}ms, limit: ${LIMIT || "all"}`)

    const state = { ok: 0, skipped: 0, fail: 0, inFlight: 0, failed: [] }

    if (SOURCE === "lumina") {
        let page = START_PAGE
        let totalPages = Infinity
        let pagesDone = 0

        while (!shouldStop && page <= totalPages) {
            if (MAX_PAGES > 0 && pagesDone >= MAX_PAGES) break
            if (LIMIT > 0 && state.ok >= LIMIT) break

            const apiUrl = `https://luminabot.net/api/cards?page=${page}`
            console.log(`\n📄 Fetching Lumina page ${page}${isFinite(totalPages) ? `/${totalPages}` : ""}...`)
            const data = await fetchJsonWithRetry(apiUrl)
            const rawCards = Array.isArray(data.cards) ? data.cards : []
            if (!rawCards.length) break

            if (data.pagination && data.pagination.totalPages) {
                totalPages = data.pagination.totalPages
            }

            const normalized = rawCards.map(normalizeLuminaCard)
            await processBatch(normalized, state)

            page++
            pagesDone++
        }
    } else {
        if (!INPUT_FILE || !fs.existsSync(INPUT_FILE)) {
            console.error(`❌ Please pass --input <cards.json> for source "${SOURCE}"`)
            process.exit(1)
        }
        const raw = JSON.parse(fs.readFileSync(INPUT_FILE, "utf8"))
        const list = Array.isArray(raw) ? raw : raw.cards || []
        const normalized = list.map(normalizeCustomCard)
        console.log(`📋 Loaded ${normalized.length} cards from ${INPUT_FILE}`)
        await processBatch(normalized, state)
    }

    if (state.failed.length) {
        fs.writeFileSync(FAILED_FILE, JSON.stringify(state.failed, null, 2))
    }

    console.log(`\n🏁 Done! Saved: ${state.ok}, skipped: ${state.skipped}, failed: ${state.fail}`)
    if (state.failed.length) console.log(`   Failed log: ${FAILED_FILE}`)
}

main().catch(err => {
    console.error("❌ Fatal:", err.message)
    process.exit(1)
})
