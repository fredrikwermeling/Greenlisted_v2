//
// Green Listed v2.0
//
// Genomic context for one sgRNA.
//
// To check a knockout by Sanger sequencing (ICE, TIDE) you need PCR primers
// around the cut site, and for that you need the genomic sequence around the
// guide. The manual route is to BLAT the spacer at UCSC and copy flanking
// sequence out by hand. This does the same thing from a button on the results
// table: it fetches 500 bp either side of the spacer from the UCSC Genome
// Browser API, marks the spacer, PAM, cut site and exons, and offers the
// sequence in the forms that survive a paste — a FASTA with the spacer in
// upper case, an HTML copy for Word, a GenBank file for SnapGene or Benchling,
// and a link that opens Primer-BLAST with the sequence and primer windows
// already filled in.
//
// The guide is located by searching for spacer + NGG inside the gene, never
// by the coordinates in the library file. The mouse libraries that carry
// coordinates (Brie, VBC) are on mm10, the current assembly is mm39, and the
// other libraries have no coordinates at all; one search-based path serves
// every library and both species the same way.
//
// On demand only: one guide per click, three UCSC requests at most, results
// cached for the session, and the requests spaced a second apart as UCSC
// asks. Nothing here runs during a design.
//

const _GC_API = "https://api.genome.ucsc.edu"

const _GC_GENOMES = {
    human: { genome: "hg38", assembly: "GRCh38/hg38", organism: "Homo sapiens" },
    mouse: { genome: "mm39", assembly: "GRCm39/mm39", organism: "Mus musculus" }
}

// Tracks the gene-symbol search is trusted from, best first. RefSeq Select
// is one transcript per gene on both assemblies (on hg38 it is the MANE
// Select set); the rest catch a symbol RefSeq has since renamed.
const _GC_SEARCH_TRACKS = ["ncbiRefSeqSelect", "mane", "ncbiRefSeqCurated", "refGene", "ncbiRefSeq", "knownGene", "hgnc"]
// Where the exons come from, tried in order until one has a transcript in
// the window.
const _GC_TX_TRACKS = ["ncbiRefSeqSelect", "ncbiRefSeqCurated"]

const _GC_GENE_PAD = 2000          // bp added either side of the gene span before searching
const _GC_MAX_SPAN = 3000000       // UCSC returned 2.2 Mb (DMD) in two seconds; anything past this is refused
const _GC_FLANK_DEFAULT = 500
const _GC_FLANK_MIN = 100
const _GC_FLANK_MAX = 2000
const _GC_MIN_GAP_MS = 1000        // UCSC asks for at most one request per second
// Primer-BLAST's own form POSTs to primertool.cgi; index.cgi only renders the
// form. Posting straight to the tool matters for two reasons: the form page
// silently drops USER_SEQLOC, which is the parameter that stops the run
// halting on a "which of these hits did you mean" page, and a GET URL is
// capped near 8 kB, which a long flank would exceed.
// The form page. Submitting straight to the engine behind it (primertool.cgi)
// was tried and abandoned: a direct submission carries only the parameters we
// send, and the ones that bound the BLAST are among those the form supplies
// but a link cannot. Runs launched that way analyzed 2,000,000 hits against
// the form's 50,000 and searched 50,000 target sequences against its 100, and
// took ten minutes or more where the form takes about two. Sending the full
// field set did not fix it either. So the form is the only route.
const _GC_PB_FORM_URL = "https://www.ncbi.nlm.nih.gov/tools/primer-blast/index.cgi"
const _GC_PB_STORE = "greenlisted.primerBlastSettings"
// Bumped whenever the defaults below change meaning. A store written under
// an older version is dropped rather than merged, so a new default is not
// silently overridden by the previous default sitting in localStorage.
const _GC_PB_VERSION = 6

var _GC = {
    locus: new Map(),     // genome|symbol|spacer -> locate result
    seq: new Map(),       // genome|chrom|start|end -> dna (plus strand, upper case)
    tx: new Map(),        // genome|chrom|start|end -> transcripts in that window
    rep: new Map(),       // genome|chrom|start|end -> RepeatMasker intervals
    lastCall: 0,
    queue: Promise.resolve(),
    current: null,        // what the modal is showing, see _gcShow()
    usedThisRun: false,   // for the methods text
    pb: null,             // Primer-BLAST settings, loaded lazily from localStorage
    primers: new Map(),   // genome|guide|spacer -> the primers marked on it, kept while the page is open
    oligoNum: new Map()   // same key -> the number the user gave the guide in oligo names
}

// A sequencing amplicon for ICE or TIDE. The primer windows are not stored
// as fixed positions but derived from the flank: everything up to `minDist`
// before the cut is open to the forward primer, everything from `minDist`
// after it to the reverse. At the default 500 bp flank that is the first and
// last 350 bp, and the windows move with the flank instead of going stale.
// With a product of at least 500 bp that satisfies both tools' published
// guidance — ICE asks for primers 150 bp or more from the cut and a 400 to
// 800 bp amplicon, TIDE for the break about 200 bp into the read (100 bp at
// minimum, for its alignment window) and a 500 to 1500 bp amplicon — while
// leaving room to move when the perfect primer does not exist. The
// specificity check runs against the genome of the guide's species, since
// the template is genomic DNA. The rest are Primer-BLAST's own defaults.
// Anything the user changes is kept in localStorage, so their usual
// settings are entered once.
const _GC_PB_DEFAULTS = {
    minDist: 150,
    // The same numbers as the Sanger preset, because that is the readout the
    // panel opens on. They were kept in two places and drifted: the preset
    // gained a maximum and this did not, so a user who never pressed a preset
    // button — which is everyone, since Sanger is already selected — carried
    // on sending no maximum at all.
    productMin: 500, productMax: 800,
    tmMin: "", tmOpt: "", tmMax: "", tmDiff: "",
    sizeMin: "", sizeOpt: "", sizeMax: "",
    gcMin: "", gcMax: "",
    // Primer-BLAST returns 10 pairs by default. Choosing between ten is slower
    // to run and slower to read, and the pairs past the first few are variations
    // on the same two or three sites. Five is enough to have a choice.
    numReturn: 5,
    db: "PRIMERDB/genome_selected_species"
}

// What Primer-BLAST itself uses when a field is left empty, read off its form.
// Shown as placeholder text so the panel does not look as though this tool
// picked the numbers, and so an empty box is obviously "their default".
const _GC_PB_STOCK = {
    productMin: 70, productMax: 1000,
    tmMin: 57, tmOpt: 60, tmMax: 63, tmDiff: 3,
    sizeMin: 15, sizeOpt: 20, sizeMax: 25,
    gcMin: 20, gcMax: 80,
    numReturn: 10
}


// The two ways people read a CRISPR edit want opposite things from the PCR,
// and the difference is large enough that picking one should not mean editing
// three boxes.
//
//   Sanger, for ICE or TIDE, reads one long trace across the cut. It needs the
//   primers well clear of the edit so the trace has settled before it arrives,
//   and a product long enough to carry plenty of sequence after it.
//
//   Amplicon NGS sequences a short product many times. On a 2x150 paired-end
//   run the whole amplicon has to fit inside the reads, so it must be short
//   and the cut has to sit near the middle; the clearance only needs to keep
//   an indel off the primer itself.
const _GC_PB_PRESETS = {
    sanger: {
        label: "Sanger — ICE / TIDE",
        note: "One long read across the cut, with the edit about a third of the way in. Primers well clear of it, product 500 to 800 bp.",
        // The maximum matters as much as the minimum. Left open, Primer-BLAST
        // has no reason to keep the product short and takes the primers to the
        // ends of the windows: on a 1,020 bp template that put the cut 455 and
        // 475 bases from the two primers, readable but past the part of the
        // trace where a read is at its best. Capped at 800 — ICE asks for
        // 400-800, TIDE for 500-1500, so 500-800 satisfies both — the cut
        // lands 250-400 bases in from whichever primer it is read with.
        values: { minDist: 150, productMin: 500, productMax: 800 }
    },
    ngs: {
        label: "Amplicon NGS",
        note: "Sized to be the longest a 2×150 paired-end read can still merge across, so large deletions are not lost.",
        values: { minDist: 50, productMin: 220, productMax: 280 }
    }
}

// Which preset the current settings correspond to, or "custom" once any of the
// three values has been changed by hand.
function _gcPbActivePreset() {
    const pb = _gcPbLoad()
    for (const id in _GC_PB_PRESETS) {
        const v = _GC_PB_PRESETS[id].values
        if (String(pb.minDist) === String(v.minDist) &&
            String(pb.productMin) === String(v.productMin) &&
            String(pb.productMax) === String(v.productMax)) return id
    }
    return "custom"
}

function GC_pbPreset(id) {
    const preset = _GC_PB_PRESETS[id]
    if (!preset) return
    for (const k in preset.values) GC_pbChange(k, preset.values[k])
    if (_GC.current && _GC.current.site) _gcShow()
}

const _GC_PB_DBS = [
    // NCBI's own wording, so the choice here is recognisable as the one
    // selected on the Primer-BLAST page. "Primary assembly only" is the part
    // that matters and the part "reference assembly" failed to say: it leaves
    // out the ALT haplotypes and patch scaffolds, which are second copies of
    // regions already in the chromosomes. Searched with those in, a perfectly
    // specific pair comes back hitting its own locus several times over.
    { value: "PRIMERDB/genome_selected_species", label: "Genomes for selected eukaryotic organisms (primary assembly only)" },
    { value: "refseq_representative_genomes", label: "RefSeq representative genomes" },
    { value: "refseq_mrna", label: "RefSeq mRNA" }
]

// =============================================================================
// Entry points from the results table
// =============================================================================

// Extra column for the "Oligos to order" view. The rows carry the symbol
// and the guide's index; the raw spacer is read back out of the run's
// library map, since the sequence in the row already has adapters on it.
function GC_rowExtraAdapter() {
    if (typeof searchOutput === "undefined" || !searchOutput || !searchOutput.filteredLibraryMap) return null
    const map = searchOutput.filteredLibraryMap
    return {
        header: "Inspect",
        cell: cols => {
            const symbol = _gcUnquote(cols[0])
            const id = _gcUnquote(cols[1] || "")
            if (!symbol) return null
            const idx = parseInt(id.slice(id.lastIndexOf("_") + 1), 10) - 1
            const rows = map[symbol.toLowerCase()]
            const row = rows && rows[idx]
            const spacer = row && row[settings.RNAColumn - 1]
            if (_gcIsControl(symbol)) return _gcControlExtra(symbol, spacer, id)
            return _gcButton(symbol, spacer, id)
        }
    }
}

// Same for the full output, whose rows are the library rows themselves.
function GC_rowExtraFull() {
    if (typeof settings === "undefined") return null
    return {
        header: "Inspect",
        cell: cols => {
            const symbol = _gcUnquote(cols[settings.symbolColumn - 1])
            const spacer = cols[settings.RNAColumn - 1]
            if (!symbol) return null
            if (_gcIsControl(symbol)) return _gcControlExtra(symbol, spacer, symbol)
            return _gcButton(symbol, spacer, symbol)
        }
    }
}

// UCSC's own BLAT page, with the guide already in the box.
//
// A control guide carries no gene symbol, and the Context panel finds a guide
// by searching inside its gene, so there is nothing for it to search. Placing
// one needs a genome-wide sequence search, and UCSC's is a web page rather
// than an API call the browser is allowed to make. So this hands the search
// over instead of pretending the app can do it.
function _gcBlatButton(symbol, clean, species) {
    const db = species === "mouse" ? "mm39" : "hg38"
    const url = `https://genome.ucsc.edu/cgi-bin/hgBlat?db=${db}&type=DNA&userSeq=${clean}`
    return `<a class="gcBtn gcBtnLink" href="${url}" target="_blank" rel="noopener noreferrer" ` +
           `title="A control guide has no gene to search inside, so it cannot be placed here. This runs UCSC's BLAT on the spacer and shows where in ${db} it lands.">Find in genome</a>`
}

function _gcControlExtra(symbol, spacer, id) {
    const clean = _gcCleanSpacer(spacer)
    if (!clean) return null
    const kind = (typeof LIB_controlKind === "function") ? LIB_controlKind(symbol) : null
    // Which other libraries use the same control is a fair question and needs
    // no genome at all, so it is offered for every kind of control.
    const libs = (typeof LIBX_button === "function") ? LIBX_button(symbol, clean, id) : ""
    // A non-targeting control is chosen for matching nothing, so sending it to
    // BLAT would only ever confirm the absence. Offered only for the kind that
    // does cut somewhere.
    if (kind === "nonTargeting") return libs || null
    const species = _gcSpecies()
    return (species ? _gcBlatButton(symbol, clean, species) : "") + libs || null
}

function _gcButton(symbol, spacer, id) {
    const clean = _gcCleanSpacer(spacer)
    if (!clean) return null
    const context = `<button class="gcBtn" data-symbol="${_escapeHtml(symbol)}" data-spacer="${clean}" ` +
           `data-id="${_escapeHtml(id)}" onclick="GC_openFromButton(this)" ` +
           `title="Fetch the genomic sequence around this guide from UCSC, with the spacer, PAM, cut site and exons marked. For designing PCR primers to check the edit by sequencing.">Context</button>`
    // Which other libraries pick the same guide, from the index the Validate
    // tool searches. Sits beside Context because both answer "is this the
    // guide I should order?".
    // No Libraries button here any more: the count in the "Found in other
    // libraries" column is the button now, where the number it opens is.
    return context
}

function GC_openFromButton(btn) {
    GC_open(btn.dataset.symbol, btn.dataset.spacer, btn.dataset.id)
}

// Called by runScreening when a new design lands, so the methods text only
// mentions this feature for the run it was used on.
function GC_newRun() {
    _GC.usedThisRun = false
}

function _gcUnquote(s) {
    // _spreadsheetSafe prefixes an apostrophe to symbols a spreadsheet would
    // read as a formula; that is not part of the symbol.
    return String(s == null ? "" : s).replace(/^'/, "").trim()
}

function _gcIsControl(symbol) {
    return (typeof LIB_isControlSymbol === "function") && LIB_isControlSymbol(symbol)
}

function _gcCleanSpacer(s) {
    const clean = String(s == null ? "" : s).trim().toUpperCase()
    if (!/^[ACGT]{15,30}$/.test(clean)) return null
    return clean
}

// Human or mouse, from the library name. A custom upload says nothing about
// its species, so the modal asks.
function _gcSpecies() {
    const name = (typeof settings !== "undefined" && settings.libraryName) || ""
    if (/\(human\)/i.test(name)) return "human"
    if (/\(mouse\)/i.test(name)) return "mouse"
    return null
}

// =============================================================================
// UCSC API
// =============================================================================

// Every request goes through one queue so that two clicks in quick succession
// still leave a second between calls.
function _gcFetch(path) {
    const run = async () => {
        const wait = _GC.lastCall + _GC_MIN_GAP_MS - Date.now()
        if (wait > 0) await new Promise(r => setTimeout(r, wait))
        _GC.lastCall = Date.now()
        var res
        try {
            res = await fetch(_GC_API + path)
        } catch (e) {
            throw new Error("Could not reach the UCSC Genome Browser API. Check your connection and try again.")
        }
        if (res.status === 429) throw new Error("The UCSC API is rate-limiting requests. Wait a moment and try again.")
        if (!res.ok) throw new Error(`The UCSC API answered ${res.status} ${res.statusText}.`)
        return res.json()
    }
    const p = _GC.queue.then(run, run)
    _GC.queue = p.catch(() => {})
    return p
}

// Plus-strand sequence, 0-based half-open, upper case.
async function _gcSequence(genome, chrom, start, end) {
    const key = `${genome}|${chrom}|${start}|${end}`
    if (_GC.seq.has(key)) return _GC.seq.get(key)
    const d = await _gcFetch(`/getData/sequence?genome=${genome};chrom=${chrom};start=${start};end=${end}`)
    if (!d || typeof d.dna !== "string") throw new Error("The UCSC API returned no sequence for this region.")
    const dna = d.dna.toUpperCase()
    // The bases are drawn into the page as they are, so anything but a base
    // letter (IUPAC, as UCSC writes N for gaps) means the reply is not a
    // sequence and is refused rather than shown.
    if (!/^[ACGTNRYKMSWBDHV]*$/.test(dna)) throw new Error("The UCSC API returned something other than a DNA sequence for this region.")
    _GC.seq.set(key, dna)
    return dna
}

// The gene's span from the symbol search. Search positions are 1-based
// inclusive; everything after this point is 0-based half-open like the
// sequence and track endpoints.
function _gcGeneSpan(search, symbol) {
    const matches = search && search.positionMatches ? search.positionMatches : []
    const want = symbol.toLowerCase()
    const byTrack = {}
    for (const pm of matches) byTrack[pm.trackName] = pm.matches || []

    const parse = m => {
        // Chromosome names are letters, digits and underscores (chr17,
        // chrUn_KI270742v1). Anything else in this field is not a position,
        // and the name goes into the page and into later request URLs.
        const r = /^(chr[A-Za-z0-9_]+):(\d+)-(\d+)$/.exec(m.position || "")
        if (!r) return null
        const name = String(m.posName || "").replace(/\s*\(.*$/, "").trim()
        return { chrom: r[1], start: parseInt(r[2], 10) - 1, end: parseInt(r[3], 10), name: name }
    }

    // An exact symbol match in the best track wins; a match that only came
    // through an alias is the fallback, since renamed genes still have to
    // be found.
    var exact = null, loose = null
    for (const track of _GC_SEARCH_TRACKS) {
        for (const m of byTrack[track] || []) {
            const p = parse(m)
            if (!p) continue
            if (!loose) loose = p
            if (p.name.toLowerCase() === want) { exact = p; break }
        }
        if (exact) break
    }
    const pick = exact || loose
    if (!pick) return null

    // Transcripts of one gene differ in their ends; take the union of every
    // exact-name match on the same chromosome that overlaps the pick.
    var span = { chrom: pick.chrom, start: pick.start, end: pick.end, name: pick.name, exact: !!exact }
    for (const track of _GC_SEARCH_TRACKS) {
        for (const m of byTrack[track] || []) {
            const p = parse(m)
            if (!p || p.chrom !== span.chrom || p.name.toLowerCase() !== want) continue
            if (p.end < span.start - 50000 || p.start > span.end + 50000) continue
            span.start = Math.min(span.start, p.start)
            span.end = Math.max(span.end, p.end)
        }
    }
    return span
}

function _gcRevComp(s) {
    const map = { A: "T", C: "G", G: "C", T: "A", N: "N", a: "t", c: "g", g: "c", t: "a", n: "n" }
    var out = ""
    for (var i = s.length - 1; i >= 0; i--) out += map[s[i]] || s[i]
    return out
}

// Every spacer + NGG site on either strand. Positions are offsets into dna
// and refer to the spacer itself on the plus strand.
function _gcFindSpacer(dna, spacer) {
    const hits = []
    const rc = _gcRevComp(spacer)
    var m
    const plus = new RegExp(`(?=${spacer}[ACGT]GG)`, "g")
    while ((m = plus.exec(dna)) !== null) { hits.push({ strand: "+", spacerStart: m.index }); plus.lastIndex = m.index + 1 }
    const minus = new RegExp(`(?=CC[ACGT]${rc})`, "g")
    while ((m = minus.exec(dna)) !== null) { hits.push({ strand: "-", spacerStart: m.index + 3 }); minus.lastIndex = m.index + 1 }
    return hits
}

// Names to try for one library entry, best first. Jacquere and Julianna list
// roughly 2,950 genes under a piped label — "ACE|nan" where the second field
// is a missing value, or "ABCF2|ABCF2-H2BK1" where the guide also hits a
// read-through transcript. Neither is a gene symbol any browser knows, so
// searching the label verbatim finds nothing; the parts are real symbols.
function _gcSymbolCandidates(symbol) {
    const raw = String(symbol || "").trim()
    const out = [raw]
    if (raw.includes("|")) {
        for (const part of raw.split("|")) {
            const t = part.trim()
            // "nan" is how a missing second field was written out when these
            // library files were built; it is not a gene.
            if (t && t.toLowerCase() !== "nan" && !out.includes(t)) out.push(t)
        }
    }
    return out
}

async function _gcLocate(species, symbol, spacer) {
    const g = _GC_GENOMES[species]
    const key = `${g.genome}|${symbol.toLowerCase()}|${spacer}`
    if (_GC.locus.has(key)) return _GC.locus.get(key)

    // Try each candidate name until one resolves to a gene. Only the search
    // is repeated; everything after it runs once.
    var search = null, span = null, usedSymbol = symbol
    for (const cand of _gcSymbolCandidates(symbol)) {
        search = await _gcFetch(`/search?search=${encodeURIComponent(cand)};genome=${g.genome}`)
        span = _gcGeneSpan(search, cand)
        if (span) { usedSymbol = cand; break }
    }
    var result
    if (!span) {
        result = { status: "noGene" }
    } else {
        const start = Math.max(0, span.start - _GC_GENE_PAD)
        const end = span.end + _GC_GENE_PAD
        if (end - start > _GC_MAX_SPAN) {
            result = { status: "tooLong", span: span }
        } else {
            const dna = await _gcSequence(g.genome, span.chrom, start, end)
            var used = spacer
            var hits = _gcFindSpacer(dna, used)
            // A leading G that was added for the U6 promoter is not part of
            // the genomic match.
            if (!hits.length && spacer.length > 19 && spacer[0] === "G") {
                used = spacer.slice(1)
                hits = _gcFindSpacer(dna, used)
            }
            if (!hits.length) {
                result = { status: "noHit", span: span, searched: { chrom: span.chrom, start: start, end: end } }
            } else {
                const sites = hits.map(h => ({
                    chrom: span.chrom, strand: h.strand,
                    spacerStart: start + h.spacerStart, spacer: used, trimmed: used !== spacer
                }))
                result = { status: sites.length === 1 ? "ok" : "multi", sites: sites, span: span,
                           usedSymbol: usedSymbol, renamed: usedSymbol !== symbol }
            }
        }
    }
    _GC.locus.set(key, result)
    return result
}

// The genomic span of one codon, walking the CDS the same way
// _gcCodingPosition walks it in the other direction.
function _gcCodonSpan(tx, codon) {
    if (!tx || !(tx.cdsStart < tx.cdsEnd) || !(codon > 0)) return null
    const exons = tx.strand === "+" ? tx.exons : tx.exons.slice().reverse()
    const want = [(codon - 1) * 3, (codon - 1) * 3 + 1, (codon - 1) * 3 + 2]
    const pos = []
    var counted = 0
    for (const [es, ee] of exons) {
        const a = Math.max(es, tx.cdsStart), b = Math.min(ee, tx.cdsEnd)
        if (a >= b) continue
        const len = b - a
        for (const w of want) {
            if (w >= counted && w < counted + len) {
                const within = w - counted
                pos.push(tx.strand === "+" ? a + within : b - 1 - within)
            }
        }
        counted += len
    }
    return pos.length ? { lo: Math.min(...pos), hi: Math.max(...pos) } : null
}

// Does this guide sit on the hotspot mutation the chosen cell line carries?
//
// Worth asking because the answer is sometimes yes: across the 36 guides the
// human library holds for the twelve genes DepMap names a hotspot in, two sit
// on one — both on codon 61 of a RAS gene. Where it lands decides whether it
// matters. A mismatch in the ten bases next to the PAM usually stops Cas9
// cutting that allele; one at the far end is usually tolerated; one in the PAM
// itself stops it outright.
//
// Only the variants DepMap names outright can be checked, since only those
// carry a codon number. Everything else about the cell line's genotype is
// invisible here.
function _gcHotspotOnSpacer(v, cellLine) {
    if (!v || !v.cur || !v.cur.tx || !cellLine) return null
    if (typeof HOT_variant !== "function") return null
    const symbol = v.cur.tx.gene || v.cur.symbol
    const variant = HOT_variant(cellLine, symbol)
    if (variant === null) return null                     // no hotspot in this line
    const m = /p\.[A-Za-z](\d+)/.exec(variant || "")
    if (!m) return { variant: variant, symbol: symbol, codon: null }  // named but not by codon, or unnamed
    const codon = parseInt(m[1], 10)
    const span = _gcCodonSpan(v.cur.tx, codon)
    if (!span) return { variant: variant, symbol: symbol, codon: codon, span: null }

    const site = v.cur.site
    const L = site.spacer.length
    // Spacer and PAM as plus-strand intervals.
    const spacer = { lo: site.spacerStart, hi: site.spacerStart + L - 1 }
    const pam = site.strand === "+"
        ? { lo: spacer.hi + 1, hi: spacer.hi + 3 }
        : { lo: spacer.lo - 3, hi: spacer.lo - 1 }
    const hitsPam = span.lo <= pam.hi && pam.lo <= span.hi
    const hitsSpacer = span.lo <= spacer.hi && spacer.lo <= span.hi
    if (!hitsPam && !hitsSpacer) return { variant: variant, symbol: symbol, codon: codon, where: "outside" }

    // How far the nearest base of the codon is from the PAM end of the spacer:
    // 1 is the base against the PAM, 20 the far end.
    const nearest = site.strand === "+"
        ? L - (Math.min(span.hi, spacer.hi) - spacer.lo)
        : Math.max(span.lo, spacer.lo) - spacer.lo + 1
    return {
        variant: variant, symbol: symbol, codon: codon,
        where: hitsPam ? "pam" : (nearest <= 10 ? "seed" : "distal"),
        positionFromPam: hitsPam ? 0 : nearest
    }
}

// Transcripts overlapping a window, from the first track that has any.
async function _gcTranscripts(genome, chrom, start, end) {
    const key = `${genome}|${chrom}|${start}|${end}`
    if (_GC.tx.has(key)) return _GC.tx.get(key)
    var list = []
    for (const track of _GC_TX_TRACKS) {
        const d = await _gcFetch(`/getData/track?genome=${genome};track=${track};chrom=${chrom};start=${start};end=${end}`)
        var items = d ? d[track] : null
        if (items && !Array.isArray(items)) items = Object.values(items).flat()
        if (!items || !items.length) continue
        list = items.filter(t => t.exonStarts && t.exonEnds).map(t => {
            const starts = String(t.exonStarts).split(",").filter(x => x !== "").map(Number)
            const ends = String(t.exonEnds).split(",").filter(x => x !== "").map(Number)
            return {
                name: t.name, gene: t.name2 || "", strand: t.strand,
                txStart: t.txStart, txEnd: t.txEnd, cdsStart: t.cdsStart, cdsEnd: t.cdsEnd,
                exons: starts.map((s, i) => [s, ends[i]]),
                track: track === "ncbiRefSeqSelect" ? "RefSeq Select" : "RefSeq Curated"
            }
        })
        if (list.length) break
    }
    _GC.tx.set(key, list)
    return list
}

// RepeatMasker over the same window.
//
// This is the one thing about a template that decides where a primer may go
// and cannot be seen by reading the sequence. Roughly half of the human
// genome is repeat, and a primer inside an Alu primes in a million other
// places, which gives a mixed Sanger trace that looks exactly like editing.
// Worse, a flank that is mostly repeat leaves only a narrow strip where any
// primer can sit, and that is worth knowing before wondering why every
// candidate came back crowded against the cut.
//
// Failure here is not fatal: the window still draws and the export still
// writes, only without the repeat annotation. So this never throws.
async function _gcRepeats(genome, chrom, start, end) {
    const key = `${genome}|${chrom}|${start}|${end}`
    if (_GC.rep.has(key)) return _GC.rep.get(key)
    var out = []
    try {
        const d = await _gcFetch(`/getData/track?genome=${genome};track=rmsk;chrom=${chrom};start=${start};end=${end}`)
        var items = d ? d.rmsk : null
        if (items && !Array.isArray(items)) items = Object.values(items).flat()
        if (Array.isArray(items)) {
            out = items
                .filter(r => r.genoStart != null && r.genoEnd != null)
                .map(r => ({
                    start: Number(r.genoStart), end: Number(r.genoEnd),
                    name: r.repName || "", cls: r.repClass || "", family: r.repFamily || ""
                }))
                .sort((a, b) => a.start - b.start)
        }
    } catch (e) {
        console.warn("RepeatMasker lookup failed; the window is drawn without it.", e)
        return []          // not cached, so a later window may still get it
    }
    _GC.rep.set(key, out)
    return out
}

// Where the cut falls in the coding sequence, as a base and a codon of the
// protein. Working this out from the exon list is exactly the sort of
// arithmetic that is easy to get quietly wrong by one codon, so it is done
// once here rather than left to whoever reads the file.
function _gcCodingPosition(tx, cutAfterPos) {
    if (!tx || !(tx.cdsStart < tx.cdsEnd)) return null
    // The base immediately 3' of the cut on the plus strand.
    const pos = cutAfterPos + 1
    if (pos < tx.cdsStart || pos >= tx.cdsEnd) return null
    const exons = tx.strand === "+" ? tx.exons : tx.exons.slice().reverse()
    var counted = 0
    for (const [es, ee] of exons) {
        const a = Math.max(es, tx.cdsStart), b = Math.min(ee, tx.cdsEnd)
        if (a >= b) continue
        if (pos >= a && pos < b) {
            const within = tx.strand === "+" ? pos - a : b - 1 - pos
            const cdsBase = counted + within + 1              // 1-based
            const codon = Math.ceil(cdsBase / 3)
            var cdsLength = 0
            for (const [s2, e2] of exons) {
                const a2 = Math.max(s2, tx.cdsStart), b2 = Math.min(e2, tx.cdsEnd)
                if (a2 < b2) cdsLength += b2 - a2
            }
            // The trailing stop codon is not a residue of the protein.
            const proteinLength = Math.max(0, Math.floor(cdsLength / 3) - 1)
            return { cdsBase: cdsBase, codon: codon, proteinLength: proteinLength }
        }
        counted += b - a
    }
    return null
}

// The transcript to annotate: the gene's own, overlapping the guide if it
// can, otherwise whatever overlaps the guide.
function _gcPickTranscript(list, symbol, site) {
    const want = symbol.toLowerCase()
    const spacerEnd = site.spacerStart + site.spacer.length
    const overlaps = t => t.txStart < spacerEnd && t.txEnd > site.spacerStart
    const named = t => t.gene.toLowerCase() === want
    return list.find(t => named(t) && overlaps(t)) || list.find(overlaps) || list.find(named) || null
}

// =============================================================================
// Building the annotated window
// =============================================================================

// The window is the spacer + PAM span plus `flank` on each side, in plus
// strand coordinates. Every base gets its features here; orientation is
// applied afterwards by flipping the array.
function _gcBuildPlus(site, tx, flank, dna, windowStart) {
    const L = site.spacer.length
    const spacerEnd = site.spacerStart + L
    const pamStart = site.strand === "+" ? spacerEnd : site.spacerStart - 3
    const pamEnd = pamStart + 3
    // SpCas9 cuts 3 nt from the PAM, between guide positions L-3 and L-2.
    // On the plus strand that is after plus index spacerStart+L-4 for a plus
    // guide and after spacerStart+2 for a minus guide.
    const cutAfter = site.strand === "+" ? site.spacerStart + L - 4 : site.spacerStart + 2

    const bases = []
    for (var i = 0; i < dna.length; i++) {
        const pos = windowStart + i
        const b = { base: dna[i], pos: pos, spacer: false, pam: false, exon: 0, coding: false, cutAfter: pos === cutAfter }
        if (pos >= site.spacerStart && pos < spacerEnd) b.spacer = true
        else if (pos >= pamStart && pos < pamEnd) b.pam = true
        if (tx) {
            for (var k = 0; k < tx.exons.length; k++) {
                if (pos >= tx.exons[k][0] && pos < tx.exons[k][1]) {
                    b.exon = tx.strand === "+" ? k + 1 : tx.exons.length - k
                    b.coding = tx.cdsStart < tx.cdsEnd && pos >= tx.cdsStart && pos < tx.cdsEnd
                    break
                }
            }
        }
        bases.push(b)
    }
    return bases
}

// Reverse complement of the annotated window. The cut sits between two
// bases; after the flip it is still between the same two bases, but the one
// that used to be on its right is now on its left, so the flag moves to it.
function _gcFlip(bases) {
    const out = []
    for (var i = bases.length - 1; i >= 0; i--) {
        const b = Object.assign({}, bases[i])
        b.base = _gcRevComp(b.base)
        b.cutAfter = i > 0 && bases[i - 1].cutAfter
        out.push(b)
    }
    return out
}

// Contiguous runs of the same annotation, as 1-based inclusive ranges in the
// displayed orientation. Used by the FASTA header and the GenBank features.
function _gcRanges(bases, keyOf) {
    const ranges = []
    var cur = null
    bases.forEach((b, i) => {
        const key = keyOf(b)
        if (key && cur && cur.key === key && cur.end === i) { cur.end = i + 1; return }
        if (key) { cur = { key: key, start: i + 1, end: i + 1, b: b }; ranges.push(cur) } else cur = null
    })
    return ranges
}

// Where the guide falls in the transcript: an exon, an intron between two, or
// outside it altogether. Judged at the cut site.
function _gcExonSummary(bases, tx) {
    if (!tx) return "no RefSeq transcript found in this window"
    const idx = bases.findIndex(b => b.cutAfter)
    const at = bases[idx] || bases[Math.floor(bases.length / 2)]
    if (at.exon) {
        // How close the cut is to the end of its exon, when that is close
        // enough to matter: the spacer and PAM cover the shading there, so the
        // figure alone does not show it.
        const ex = at.exon
        var left = 0, right = 0, i
        for (i = idx; i >= 0 && bases[i].exon === ex; i--) left++
        const leftOpen = i < 0
        for (i = idx + 1; i < bases.length && bases[i].exon === ex; i++) right++
        const rightOpen = i >= bases.length
        const edge = Math.min(leftOpen ? Infinity : left, rightOpen ? Infinity : right)
        const near = (idx >= 0 && edge <= 50) ? `, ${edge} bp from the exon's end` : ""
        return `exon ${ex} of ${tx.exons.length} (${at.coding ? "coding" : "UTR"})${near}`
    }
    const pos = at.pos
    if (pos < tx.txStart || pos >= tx.txEnd) return "outside the transcript"
    // Exons are stored in plus order; number them by transcript strand.
    for (var k = 0; k + 1 < tx.exons.length; k++) {
        if (pos >= tx.exons[k][1] && pos < tx.exons[k + 1][0]) {
            const a = tx.strand === "+" ? k + 1 : tx.exons.length - k - 1
            const b = tx.strand === "+" ? k + 2 : tx.exons.length - k
            return `intron between exons ${Math.min(a, b)} and ${Math.max(a, b)}`
        }
    }
    return "intron"
}

// =============================================================================
// Modal
// =============================================================================

// speciesOverride: the genome to look in when the caller names it (a sequence
// given by hand in Validate sgRNA); otherwise the genome of the library or of
// the custom guide.
function GC_open(symbol, spacer, guideId, speciesOverride) {
    const clean = _gcCleanSpacer(spacer)
    _GC.current = {
        symbol: symbol, spacer: clean, guideId: guideId || symbol,
        species: speciesOverride || (typeof CG_speciesFor === "function" && CG_speciesFor(symbol, clean)) || _gcSpecies(), flank: _GC_FLANK_DEFAULT, pendingFlank: null, orientation: "guide",
        locus: null, site: null, tx: null, bases: null, windowStart: null
    }
    // Primers stay with the guide, so closing the panel to check something
    // else and coming back does not lose what was pasted.
    const pKey = `${_GC.current.species}|${_GC.current.guideId}|${clean}`
    if (!_GC.primers.has(pKey)) _GC.primers.set(pKey, [{ label: "", seq: "" }, { label: "", seq: "" }])
    _GC.current.primers = _GC.primers.get(pKey)
    _GC.current.pKey = pKey
    document.getElementById("gcModal").className = "fazeIn upset-modal-overlay"
    document.getElementById("gcTitle").textContent = `Genomic context — ${_GC.current.guideId}`
    if (!clean) {
        _gcMessage(`<p>${_escapeHtml(String(spacer))} is not a DNA sequence, so there is nothing to look up.</p>`)
        return
    }
    if (!_GC.current.species) {
        const why = _gcSharedRow(clean)
            ? "The guide is in both a human and a mouse library; open it in each to compare."
            : "The uploaded library does not say."
        _gcMessage(
            `<p>Which genome should <b>${_escapeHtml(symbol)}</b> be looked up in? ${why}</p>` +
            `<div class="gcRow gcCenter">` +
            `<button class="validate-btn" onclick="GC_setSpecies('human')">Human (hg38)</button>` +
            `<button class="validate-btn" onclick="GC_setSpecies('mouse')">Mouse (mm39)</button>` +
            (_gcSharedRow(clean) ? `<button class="validate-btn" onclick="GC_compareSpecies()">Compare human and mouse</button>` : "") +
            `</div>`)
        return
    }
    _gcRun()
}

function GC_close() {
    document.getElementById("gcModal").className = "fazeOut upset-modal-overlay"
}

function GC_setSpecies(species) {
    if (!_GC.current) return
    _GC.current.species = species
    // In the human-mouse shared set the guide's gene has a name in each
    // species, and the lookup wants the one of the genome chosen: Trp53 on
    // mm39, not the TP53 the user may have searched.
    const row = _gcSharedRow(_GC.current.spacer)
    if (row) {
        const col = species === "mouse" ? 3 : 0   // Human gene, Mouse gene
        const name = String(row[col] || "").split("|")[0].trim()
        if (name) _GC.current.symbol = name
    }
    _gcRun()
}

// =============================================================================
// Human and mouse side by side
// =============================================================================

// For a guide of the human-mouse shared set: the stretch around the cut in
// each genome, one above the other. Both are read on the guide's own strand
// with the same flank on each side, so the spacers line up base for base and
// so does everything around them, up to the first indel between the species.
// That is not an alignment; it is meant to show whether the guide's
// surroundings, and the exon it cuts, are conserved, which is what decides
// whether one guide behaves alike in both.
const _GC_CMP_FLANK = 50

async function GC_compareSpecies() {
    const cur = _GC.current
    if (!cur) return
    const row = _gcSharedRow(cur.spacer)
    if (!row) return
    _gcStatus(`Looking up ${cur.spacer} in hg38 and mm39…`, `From the ${_GC_SOURCE}.`)
    const names = { human: String(row[0] || "").split("|")[0].trim(), mouse: String(row[3] || "").split("|")[0].trim() }
    const out = {}
    for (const sp of ["human", "mouse"]) {
        try {
            out[sp] = await _gcCompareOne(sp, names[sp], cur.spacer)
        } catch (e) {
            out[sp] = { error: e.message }
        }
        if (_GC.current !== cur) return
    }
    _gcMessage(_gcCompareHtml(cur, names, out))
}

async function _gcCompareOne(species, symbol, spacer) {
    const g = _GC_GENOMES[species]
    const locus = await _gcLocate(species, symbol, spacer)
    if (locus.status === "noGene") return { error: `${symbol} was not found in ${g.assembly}.` }
    if (locus.status === "tooLong") return { error: `${symbol} is too long to search.` }
    if (locus.status === "noHit") return { error: `The spacer + NGG was not found in ${symbol} ± 2 kb.` }
    const site = locus.sites[0]
    const L = site.spacer.length
    const ws = Math.max(0, site.spacerStart - _GC_CMP_FLANK)
    const we = site.spacerStart + L + _GC_CMP_FLANK
    const dna = await _gcSequence(g.genome, site.chrom, ws, we)
    const txList = await _gcTranscripts(g.genome, site.chrom, ws, we)
    const tx = _gcPickTranscript(txList, locus.usedSymbol || symbol, site)
    const plus = _gcBuildPlus(site, tx, _GC_CMP_FLANK, dna, ws)
    const bases = site.strand === "+" ? plus : _gcFlip(plus)
    return {
        g: g, site: site, tx: tx, bases: bases, sites: locus.sites.length,
        summary: _gcExonSummary(bases, tx),
        coding: _gcCodingPosition(tx, (plus.find(b => b.cutAfter) || {}).pos),
        region: `${site.chrom}:${(ws + 1).toLocaleString("en-US")}-${we.toLocaleString("en-US")} (${site.strand})`
    }
}

function _gcCompareHtml(cur, names, out) {
    const label = { human: "Human", mouse: "Mouse" }
    var meta = `<div class="gcMeta">` +
        `<div class="gcKey">Guide</div><div class="gcVal">${_escapeHtml(cur.guideId)} — 5'-${cur.spacer}-3'</div>`
    for (const sp of ["human", "mouse"]) {
        const r = out[sp]
        var val
        if (r.error) {
            val = `<span class="gcError">${_escapeHtml(r.error)}</span>`
        } else {
            val = `<i>${_escapeHtml(r.tx ? r.tx.gene : names[sp])}</i>, ${r.g.assembly} ${_escapeHtml(r.region)}; cut in ${_escapeHtml(r.summary)}` +
                (r.coding ? `, codon ${r.coding.codon} of ${r.coding.proteinLength}` : "") +
                (r.sites > 1 ? `; the spacer occurs ${r.sites} times here, the first is shown` : "")
        }
        meta += `<div class="gcKey">${label[sp]}</div><div class="gcVal">${val}</div>`
    }
    meta += `</div>`

    const open = `<div class="gcRow gcCenter">` +
        `<button class="validate-btn" onclick="GC_setSpecies('human')">Open in human (hg38)</button>` +
        `<button class="validate-btn" onclick="GC_setSpecies('mouse')">Open in mouse (mm39)</button></div>`
    const h = out.human, m = out.mouse
    if (h.error || m.error) return meta + open

    // Same length by construction unless one sits at a chromosome end.
    const n = Math.min(h.bases.length, m.bases.length)
    var same = 0, flank = 0, exonSame = 0, exonAll = 0
    for (var i = 0; i < n; i++) {
        const hb = h.bases[i], mb = m.bases[i]
        if (hb.spacer || hb.pam) continue
        const eq = hb.base.toUpperCase() === mb.base.toUpperCase()
        flank++
        if (eq) same++
        // Exon in both: the part a frameshift or in-frame repair acts on.
        if (hb.exon && mb.exon) { exonAll++; if (eq) exonSame++ }
    }
    const pct = flank ? Math.round(100 * same / flank) : 0
    const perLine = window.innerWidth < 700 ? 30 : 60
    const cls = (b, diff) => {
        const c = []
        if (b.spacer) c.push("gcSpacer")
        else if (b.pam) c.push("gcPam")
        if (b.exon) c.push(b.coding ? "gcExonC" : "gcExonU")
        if (diff) c.push("gcDiff")
        return c.join(" ")
    }
    const line = (bases, other, from, to) => {
        var html = ""
        for (var i = from; i < to; i++) {
            if (i > from && (i - from) % 10 === 0) html += " "
            const b = bases[i]
            const diff = b.base.toUpperCase() !== other[i].base.toUpperCase()
            const text = (b.spacer || b.pam) ? b.base.toUpperCase() : b.base.toLowerCase()
            html += `<span class="${cls(b, diff)}">${text}</span>`
            if (b.cutAfter) html += `<span class="gcCut" title="Cas9 cut site"></span>`
        }
        return html
    }
    var seq = `<div class="gcSeq gcCmp">`
    for (var start = 0; start < n; start += perLine) {
        const end = Math.min(n, start + perLine)
        seq += `<div class="gcLine"><span class="gcNum">Hs</span><span class="gcBases">${line(h.bases, m.bases, start, end)}</span></div>` +
               `<div class="gcLine gcCmpGap"><span class="gcNum">Mm</span><span class="gcBases">${line(m.bases, h.bases, start, end)}</span></div>`
    }
    seq += `</div>`

    const note = `<p class="gcSource">${_GC_CMP_FLANK} bp each side of the spacer + PAM, on the guide's strand, base for base. ` +
        `Outside the spacer and PAM, ${same} of ${flank} bases (${pct}%) are the same in both` +
        (exonAll ? `, ${exonSame} of ${exonAll} where both are exon` : "") + `; differences are marked. ` +
        `This is not an alignment: an insertion or deletion between the species shifts everything after it. ` +
        `Blue is coding exon and violet UTR, from each species' RefSeq transcript.</p>`
    return meta + seq + note + open
}

// The shared-set row holding this spacer, or null outside that set.
function _gcSharedRow(spacer) {
    const name = (typeof settings !== "undefined" && settings.libraryName) || ""
    if (!/^Human-mouse shared/.test(name) || !spacer || typeof _library === "undefined") return null
    for (const rows of Object.values(_library.libraryMap || {})) {
        for (const row of rows) if (String(row[(_library.rnaColumn || 2) - 1] || "").trim().toUpperCase() === spacer) return row
    }
    return null
}

// Typing only stages a value; nothing is fetched until it is applied. Keeps
// the field free while the user edits, so a half-typed "8" on the way to 800
// is not treated as a number.
function GC_flankTyped(value) {
    if (!_GC.current) return
    const raw = parseInt(value, 10)
    _GC.current.pendingFlank = isNaN(raw) ? null : raw
    _gcSyncApplyButton()
}

function GC_nudgeFlank(delta) {
    if (!_GC.current) return
    const cur = _GC.current
    const from = (cur.pendingFlank == null) ? cur.flank : cur.pendingFlank
    // Step to the next multiple of 50 so the value stays on round numbers
    // however it was typed.
    const step = Math.abs(delta)
    const next = delta > 0
        ? (Math.floor(from / step) + 1) * step
        : (Math.ceil(from / step) - 1) * step
    cur.pendingFlank = Math.max(_GC_FLANK_MIN, Math.min(_GC_FLANK_MAX, next))
    const box = document.getElementById("gcFlank")
    if (box) box.value = cur.pendingFlank
    _gcSyncApplyButton()
}

// The button label carries the staged value, so it is clear what pressing it
// will fetch and that nothing has happened yet.
function _gcSyncApplyButton() {
    const cur = _GC.current
    if (!cur) return
    const btn = document.querySelector("#gcBody .gcApply")
    if (!btn) return
    const pending = (cur.pendingFlank == null) ? cur.flank : cur.pendingFlank
    const clamped = Math.max(_GC_FLANK_MIN, Math.min(_GC_FLANK_MAX, pending))
    const dirty = clamped !== cur.flank
    btn.disabled = !dirty
    btn.classList.toggle("gcApplyOn", dirty)
    btn.textContent = dirty ? `Show ${clamped} bp` : "Showing"
    for (const b of document.querySelectorAll("#gcBody .gcStep")) {
        b.disabled = (b.textContent === "+") ? clamped >= _GC_FLANK_MAX : clamped <= _GC_FLANK_MIN
    }
}

function GC_applyFlank() {
    if (!_GC.current) return
    const cur = _GC.current
    const raw = (cur.pendingFlank == null) ? cur.flank : cur.pendingFlank
    const f = Math.max(_GC_FLANK_MIN, Math.min(_GC_FLANK_MAX, raw))
    cur.flankNotice = (raw !== f)
        ? `${raw.toLocaleString("en-US")} bp is outside the permitted ${_GC_FLANK_MIN}–${_GC_FLANK_MAX.toLocaleString("en-US")} bp range — using ${f.toLocaleString("en-US")} bp.`
        : null
    cur.pendingFlank = null
    if (f === cur.flank) { if (cur.site) _gcShow(); return }
    cur.flank = f
    if (cur.site) _gcRender()
}

// Kept for anything that sets the flank directly rather than through the box.
function GC_setFlank(value) {
    if (!_GC.current) return
    GC_flankTyped(value)
    GC_applyFlank()
}

function GC_setOrientation(o) {
    if (!_GC.current) return
    _GC.current.orientation = o === "gene" ? "gene" : "guide"
    if (_GC.current.site) _gcShow()
}

function GC_pickSite(i) {
    const cur = _GC.current
    if (!cur || !cur.locus || !cur.locus.sites[i]) return
    cur.site = cur.locus.sites[i]
    _gcRender()
}

// Look up a different symbol for the same spacer — for a gene the search
// did not know, or one the library lists under an old name.
function GC_retrySymbol() {
    const el = document.getElementById("gcSymbolInput")
    if (!el || !_GC.current) return
    const s = el.value.trim()
    if (!s) return
    _GC.current.symbol = s
    _GC.current.site = null
    _gcRun()
}

function _gcMessage(html) {
    document.getElementById("gcBody").innerHTML = html
}

function _gcStatus(text, detail) {
    _gcMessage(`<p class="gcStatus">${_escapeHtml(text)}</p>` +
        (detail ? `<p class="gcSource">${_escapeHtml(detail)}</p>` : ""))
}

// One place to name the service, so every progress line says the same thing.
const _GC_SOURCE = "UCSC Genome Browser REST API (api.genome.ucsc.edu)"


async function _gcRun() {
    const cur = _GC.current
    const g = _GC_GENOMES[cur.species]
    _gcStatus(`Searching for ${cur.spacer} in ${cur.symbol}…`,
              `Querying the ${_GC_SOURCE} for the ${cur.symbol} locus in ${g.assembly}.`)
    var locus
    try {
        locus = await _gcLocate(cur.species, cur.symbol, cur.spacer)
    } catch (e) {
        _gcMessage(`<p class="gcError">${_escapeHtml(e.message)}</p>` +
                   `<div class="gcRow"><button class="validate-btn" onclick="_gcRun()">Try again</button></div>`)
        return
    }
    if (_GC.current !== cur) return
    cur.locus = locus

    const retry = `<div class="gcRow"><label for="gcSymbolInput">Try another symbol:</label> ` +
        `<input type="text" id="gcSymbolInput" value="${_escapeHtml(cur.symbol)}" size="14"> ` +
        `<button class="validate-btn" onclick="GC_retrySymbol()">Look up</button></div>`

    if (locus.status === "noGene") {
        const tried = _gcSymbolCandidates(cur.symbol)
        _gcMessage(`<p class="gcError"><b>${_escapeHtml(cur.symbol)}</b> was not found in ${g.assembly} at UCSC` +
                   (tried.length > 1 ? ` (tried ${tried.map(t => `<b>${_escapeHtml(t)}</b>`).join(" and ")})` : "") + `. ` +
                   `Libraries built before 2020 use older symbols; try the current one.</p>` + retry)
        return
    }
    if (locus.status === "tooLong") {
        const mb = ((locus.span.end - locus.span.start) / 1e6).toFixed(1)
        _gcMessage(`<p class="gcError">${_escapeHtml(cur.symbol)} spans ${mb} Mb, more than this tool will search.</p>` + retry)
        return
    }
    if (locus.status === "noHit") {
        const s = locus.searched
        _gcMessage(`<p class="gcError">${cur.spacer} followed by NGG was not found on either strand within ` +
                   `${_escapeHtml(s.chrom)}:${(s.start + 1).toLocaleString()}-${s.end.toLocaleString()} (${_escapeHtml(cur.symbol)} ± 2 kb, ${g.assembly}).</p>` +
                   `<p>The guide may target a different gene under this symbol, or a region the current assembly places elsewhere.</p>` + retry)
        return
    }
    if (locus.status === "multi") {
        var list = `<p>${cur.spacer} + NGG occurs ${locus.sites.length} times within ${_escapeHtml(cur.symbol)}. Pick the site to show:</p><ul class="gcSites">`
        locus.sites.forEach((s, i) => {
            list += `<li><button class="validate-btn" onclick="GC_pickSite(${i})">${_escapeHtml(s.chrom)}:${(s.spacerStart + 1).toLocaleString()} (${s.strand})</button></li>`
        })
        _gcMessage(list + "</ul>")
        return
    }
    cur.site = locus.sites[0]
    _gcRender()
}

// Fetch the window and its transcripts, then draw. Re-run when the flank
// changes; the located site is kept.
async function _gcRender() {
    const cur = _GC.current
    const g = _GC_GENOMES[cur.species]
    const site = cur.site
    // The window is the spacer plus `flank` on each side, and nothing else,
    // so a 20 nt guide at the default flank gives exactly 500 + 20 + 500. The
    // PAM is not added on top of that: it sits immediately 3' of the spacer
    // and is therefore already inside the downstream flank, where it is
    // marked like any other feature.
    const L = site.spacer.length
    const windowStart = Math.max(0, site.spacerStart - cur.flank)
    const windowEnd = site.spacerStart + L + cur.flank

    _gcStatus(`Loading ${(windowEnd - windowStart).toLocaleString("en-US")} bp of sequence, its exons and its repeats…`,
              `From the ${_GC_SOURCE}: ${g.assembly} ${site.chrom}:${(windowStart + 1).toLocaleString("en-US")}-${windowEnd.toLocaleString("en-US")}, plus the overlapping RefSeq transcript and the RepeatMasker annotation.`)
    var dna, txList, repList
    try {
        dna = await _gcSequence(g.genome, site.chrom, windowStart, windowEnd)
        txList = await _gcTranscripts(g.genome, site.chrom, windowStart, windowEnd)
        // Never fatal: _gcRepeats swallows its own errors and returns [].
        repList = await _gcRepeats(g.genome, site.chrom, windowStart, windowEnd)
    } catch (e) {
        _gcMessage(`<p class="gcError">${_escapeHtml(e.message)}</p>` +
                   `<div class="gcRow"><button class="validate-btn" onclick="_gcRender()">Try again</button></div>`)
        return
    }
    if (_GC.current !== cur || cur.site !== site) return
    cur.tx = _gcPickTranscript(txList, cur.symbol, site)
    cur.windowStart = windowStart
    cur.repeats = repList || []
    cur.plusBases = _gcBuildPlus(site, cur.tx, cur.flank, dna, windowStart)
    _GC.usedThisRun = true
    _gcShow()
}

// True once a window is on screen; the output buttons only exist then, but
// a stale click during a refetch must not reach the builders.
function _gcReady() {
    return !!(_GC.current && _GC.current.site && _GC.current.plusBases)
}

// Everything the outputs need, in the displayed orientation.
function _gcView() {
    const cur = _GC.current
    const site = cur.site
    const viewStrand = cur.orientation === "guide" ? site.strand : (cur.tx ? cur.tx.strand : "+")
    const bases = viewStrand === "+" ? cur.plusBases : _gcFlip(cur.plusBases)
    const g = _GC_GENOMES[cur.species]
    const n = bases.length
    const spacerR = _gcRanges(bases, b => b.spacer ? "s" : null)[0]
    const pamR = _gcRanges(bases, b => b.pam ? "p" : null)[0]
    const cutIdx = bases.findIndex(b => b.cutAfter)
    const exonRanges = _gcRanges(bases, b => b.exon ? `e${b.exon}${b.coding ? "c" : "u"}` : null)
    const seq = bases.map(b => (b.spacer || b.pam) ? b.base.toUpperCase() : b.base.toLowerCase()).join("")
    // Repeats arrive as plus-strand half-open genomic intervals. Put them on
    // the same 1-based scale as everything else the outputs quote, flipping
    // them with the window when the guide is shown on the minus strand.
    const winEnd = cur.windowStart + n
    const repeatRanges = (cur.repeats || []).map(r => {
        const a = viewStrand === "+" ? r.start - cur.windowStart + 1 : winEnd - r.end + 1
        const b = viewStrand === "+" ? r.end - cur.windowStart : winEnd - r.start
        return { start: Math.max(1, a), end: Math.min(n, b), name: r.name, cls: r.cls, family: r.family }
    }).filter(r => r.end >= r.start).sort((x, y) => x.start - y.start)
    return {
        cur: cur, site: site, g: g, bases: bases, n: n, viewStrand: viewStrand,
        chrom: site.chrom, start1: cur.windowStart + 1, end1: cur.windowStart + n,
        spacerR: spacerR, pamR: pamR, cutAfter: cutIdx + 1,   // 1-based position of the base before the cut
        exonRanges: exonRanges, seq: seq, repeatRanges: repeatRanges,
        // Primers are named forward or reverse by the gene's strand (the
        // guide's where there is no gene), not by the strand on screen, so a
        // name does not change when the view is flipped.
        primerHits: _gcPrimerFind(seq, cur.primers || [], cutIdx, viewStrand !== (cur.tx ? cur.tx.strand : site.strand)),
        // Always resolved on the plus-strand array: the flip moves the cut
        // flag to the other of the two bases it sits between, so reading it
        // off the displayed orientation would be off by one.
        coding: _gcCodingPosition(cur.tx, (cur.plusBases[cur.plusBases.findIndex(b => b.cutAfter)] || {}).pos),
        region: `${site.chrom}:${(cur.windowStart + 1).toLocaleString("en-US")}-${(cur.windowStart + n).toLocaleString("en-US")}`,
        regionPlain: `${site.chrom}:${cur.windowStart + 1}-${cur.windowStart + n}`
    }
}

function _gcShow() {
    const v = _gcView()
    const cur = v.cur
    const tx = cur.tx
    const strandWord = s => s === "+" ? "plus" : "minus"

    const meta = []
    meta.push(["Guide", `${_escapeHtml(cur.guideId)} — 5'-${cur.spacer}-3'` +
        (cur.site.trimmed ? ` (matched without the leading G: ${cur.site.spacer})` : "")])
    meta.push(["Region", `${v.g.assembly} ${_escapeHtml(v.region)}, ${v.n.toLocaleString("en-US")} bp, ${strandWord(v.viewStrand)} strand shown` +
        (v.viewStrand === "-" ? " (reverse complement of the reference)" : "")])
    meta.push(["Guide strand", `${strandWord(cur.site.strand)} (reference)`])
    if (cur.locus && cur.locus.renamed) {
        meta.push(["Searched as", `<i>${_escapeHtml(cur.locus.usedSymbol)}</i>, from the library's <i>${_escapeHtml(cur.symbol)}</i>`])
    }
    if (tx) {
        meta.push(["Gene", `<i>${_escapeHtml(tx.gene)}</i>` +
            (tx.gene.toLowerCase() !== cur.symbol.toLowerCase() ? ` (listed in the library as <i>${_escapeHtml(cur.symbol)}</i>)` : "") +
            `, ${strandWord(tx.strand)} strand, ${tx.exons.length} exons`])
        meta.push(["Transcript", `${_escapeHtml(tx.name)} (${tx.track})`])
    } else {
        meta.push(["Gene", `no RefSeq transcript overlaps this window`])
    }
    meta.push(["Cut site", `${_gcExonSummary(v.bases, tx)}; between positions ${v.cutAfter} and ${v.cutAfter + 1} below`])
    meta.push(["Spacer", `positions ${v.spacerR.start}–${v.spacerR.end}; PAM ${v.pamR.start}–${v.pamR.end}` +
        (v.viewStrand !== cur.site.strand ? " (shown as the reverse complement, PAM first)" : "")])

    // Whether the guide sits on the mutation the chosen cell line carries in
    // this gene. Only shown when a line is picked and it has one here: for
    // every other guide there is nothing to say.
    const hotLine = (typeof _hotCellLine === "function") ? _hotCellLine() : null
    const hot = hotLine ? _gcHotspotOnSpacer(v, hotLine) : null
    if (hot) {
        const name = _escapeHtml(hotLine.name)
        const gene = `<i>${_escapeHtml(hot.symbol)}</i>`
        var text
        if (!hot.codon) {
            text = `${name} carries a hotspot mutation in ${gene}. DepMap does not name the position, so whether this guide sits on it cannot be checked here.`
        } else if (hot.where === "outside") {
            text = `${name} carries ${_escapeHtml(hot.variant)} in ${gene}, at codon ${hot.codon}. This spacer does not reach it, so it cuts both alleles alike.`
        } else if (hot.where === "pam") {
            text = `<b>${name} carries ${_escapeHtml(hot.variant)} in ${gene}, and codon ${hot.codon} falls in this guide's PAM.</b> ` +
                   `Expect the mutant allele not to be cut at all, leaving the wild-type allele edited and the mutant intact.`
        } else if (hot.where === "seed") {
            text = `<b>${name} carries ${_escapeHtml(hot.variant)} in ${gene}, and codon ${hot.codon} falls ${hot.positionFromPam} bases from the PAM, inside the seed.</b> ` +
                   `A mismatch that close to the PAM usually stops Cas9 cutting that allele.`
        } else {
            text = `${name} carries ${_escapeHtml(hot.variant)} in ${gene}, and codon ${hot.codon} touches this spacer ${hot.positionFromPam} bases from the PAM, at the far end. ` +
                   `A mismatch there is usually tolerated, so both alleles are likely to be cut, but it is worth knowing.`
        }
        meta.push(["Mutation here", text +
            ` <span class="gcHotNote">Only the hotspots DepMap names are checked. Any other variant this line carries, here or anywhere else, is invisible to this.</span>`])
    }

    var html = `<div class="gcMeta">` + meta.map(([k, val]) => `<div class="gcKey">${k}</div><div class="gcVal">${val}</div>`).join("") + `</div>`

    // "Guide" and "Gene" differ by one letter and say nothing about what
    // changes, so the choice is named by the strand each one shows. The help
    // sits on each label rather than on the pair, or hovering either one
    // explains the other.
    // Each control on its own row with a fixed-width caption, so the labels
    // and the fields line up instead of running together across one line.
    //
    // The flank is typed against a Show button rather than applied on change:
    // every change refetches from UCSC, so stepping 500 to 800 through the
    // keyboard would have fired three requests on the way.
    const pending = (cur.pendingFlank == null) ? cur.flank : cur.pendingFlank
    const dirty = pending !== cur.flank
    html += `<div class="gcControls">` +
        `<div class="gcCtrlRow">` +
        `<span class="gcCtrlLabel" title="How much genomic sequence to fetch on each side of the spacer. The PAM is counted inside this, not added to it. 500 bp suits a sequencing amplicon; go longer for a bigger product or to read through long deletions.">Flanking sequence</span>` +
        `<span class="gcStepper">` +
        `<button type="button" class="gcStep" onclick="GC_nudgeFlank(-50)" title="50 bp shorter"${pending <= _GC_FLANK_MIN ? " disabled" : ""}>&minus;</button>` +
        `<input type="number" id="gcFlank" min="${_GC_FLANK_MIN}" max="${_GC_FLANK_MAX}" step="50" value="${pending}" oninput="GC_flankTyped(this.value)" onkeydown="if(event.key==='Enter'){event.preventDefault();GC_applyFlank()}">` +
        `<button type="button" class="gcStep" onclick="GC_nudgeFlank(50)" title="50 bp longer"${pending >= _GC_FLANK_MAX ? " disabled" : ""}>+</button>` +
        `</span>` +
        `<span class="gcUnit">bp each side</span>` +
        `<span class="gcHint">${_GC_FLANK_MIN}–${_GC_FLANK_MAX}</span>` +
        `<button type="button" class="validate-btn gcApply${dirty ? " gcApplyOn" : ""}" onclick="GC_applyFlank()"${dirty ? "" : " disabled"}>` +
        `${dirty ? `Show ${pending} bp` : "Showing"}</button>` +
        `</div>` +
        `<div class="gcCtrlRow">` +
        `<span class="gcCtrlLabel" title="Which of the two DNA strands the sequence below is written out as. Both contain the same information; they differ in which one reads left to right.">Read sequence as</span>` +
        `<span class="gcOrient">` +
        `<label title="The sequence is written along the strand the sgRNA matches, so the spacer reads 5' to 3' exactly as you ordered it, with the PAM straight after. Positions of the spacer and PAM are then the same for every guide.">` +
        `<input type="radio" name="gcOrient" value="guide" ${cur.orientation === "guide" ? "checked" : ""} onchange="GC_setOrientation('guide')"> sgRNA 5'&rarr;3'</label>` +
        `<label title="${tx ? "The sequence is written along the gene's own strand, so exons run in reading order. A guide on the opposite strand then appears as its reverse complement, with the PAM (CCN) ahead of the spacer." : "Unavailable: no RefSeq transcript overlaps this window, so there is no gene strand to write along."}"${tx ? "" : ' class="gcDisabled"'}>` +
        `<input type="radio" name="gcOrient" value="gene" ${cur.orientation === "gene" ? "checked" : ""} onchange="GC_setOrientation('gene')" ${tx ? "" : "disabled"}> gene 5'&rarr;3'</label>` +
        // Whether the two choices differ at all. About half of all guides sit
        // on the gene's own strand, and for those the two options show the
        // same sequence and the control does nothing — which reads as a
        // broken setting unless it is said. For the other half they are
        // reverse complements of each other, and that is the single fact
        // needed to make sense of a PAM that appears before the spacer.
        //
        // Inside the choices, not on a row of its own: as its own row, with an
        // empty label beside it, it read as a stray sentence belonging to
        // nothing in particular.
        `<span class="gcHintUnder">${
            !tx ? "No transcript here to compare with."
            : cur.site.strand === tx.strand
                ? `Guide and gene are both on the ${strandWord(tx.strand)} strand, so the two choices show the same sequence.`
                : `Guide on the ${strandWord(cur.site.strand)} strand, gene on the ${strandWord(tx.strand)}, so the two choices are reverse complements.`
        }</span>` +
        `</span>` +
        `</div>` +
        // How the edit will be read decides how long the PCR product should be,
        // which is the setting people most often need to change and the one
        // that was hidden inside the collapsed panel.
        `<div class="gcCtrlRow">` +
        `<span class="gcCtrlLabel" title="How you intend to read the edit. This sets the product size and how far the primers are kept from the cut; both are still editable under Primer-BLAST settings.\n\nFor amplicon NGS the product is not made as short as possible on purpose. A deletion that reaches a primer site destroys the amplicon and that allele simply disappears from the data, so the longest product the reads can still merge across is the safer choice. 280 bp is the ceiling for a 2×150 paired-end run, which needs the two reads to overlap; on a 2×250 run you can raise it to about 450.">Primers for</span>` +
        `<span class="gcOrient">` +
        Object.keys(_GC_PB_PRESETS).map(id =>
            `<label title="${_escapeHtml(_GC_PB_PRESETS[id].note)}">` +
            `<input type="radio" name="gcPreset" value="${id}" ${_gcPbActivePreset() === id ? "checked" : ""} onchange="GC_pbPreset('${id}')"> ` +
            `${_escapeHtml(_GC_PB_PRESETS[id].label)}</label>`).join("") +
        (_gcPbActivePreset() === "custom"
            ? `<label class="gcDisabled" title="Your own values, set under Primer-BLAST settings below."><input type="radio" name="gcPreset" checked disabled> custom</label>`
            : "") +
        `<span class="infoDot" onclick="INFO_showModal('infoPrimerReadouts.html','Sanger or amplicon NGS')" ` +
        `title="What each choice sets and why, with links to ICE, TIDE and CRISPResso2. Click to read.">i</span>` +
        // What the chosen option does, under the choices it belongs to.
        `<span class="gcHintUnder">${_escapeHtml(_gcPbActivePreset() === "custom"
            ? "Your own settings, below."
            : _GC_PB_PRESETS[_gcPbActivePreset()].note)}</span>` +
        `</span>` +
        `</div>` +
        `</div>`

    // What the flank change did, and whether the result can still carry
    // primers. Both are consequences of the number just typed, so they sit
    // directly under it.
    const warnings = []
    if (cur.flankNotice) warnings.push(cur.flankNotice)
    const win = _gcPrimerWindows(v)
    if (win.fwdRoom < 40 || win.revRoom < 40) {
        warnings.push(`Too short for primer design: keeping ${win.minDist} bp clear of the cut leaves ` +
            `${Math.max(0, win.fwdRoom)} bp before it and ${Math.max(0, win.revRoom)} bp after. ` +
            `Raise the flank to about ${_gcFlankFor(v, win.minDist, 100)} bp.`)
    } else if (win.fwdRoom < 100 || win.revRoom < 100) {
        warnings.push(`Tight for primer design: only ${Math.min(win.fwdRoom, win.revRoom)} bp of window on one side once ` +
            `${win.minDist} bp is kept clear of the cut. About ${_gcFlankFor(v, win.minDist, 100)} bp of flank would give Primer-BLAST more to work with.`)
    }
    const pbNow = _gcPbLoad()
    const prodMin = parseInt(pbNow.productMin, 10)
    if (!isNaN(prodMin) && prodMin > v.n) {
        warnings.push(`The Primer-BLAST settings ask for a product of at least ${prodMin} bp, which is longer than this ${v.n} bp sequence — ` +
            `Primer-BLAST would return nothing. Raise the flank to at least ${Math.ceil((prodMin - (v.n - 2 * cur.flank)) / 2)} bp, or lower the minimum product size.`)
    }
    for (const w of warnings) html += `<p class="gcWarn">${_escapeHtml(w)}</p>`

    html += `<div class="gcRow gcActions">` +
        // Primer-BLAST first: designing the primers is what this panel is for,
        // and the rest are ways of taking the sequence elsewhere.
        `<button class="validate-btn btn-primary gcPrimary" onclick="GC_openPrimerBlastForm()" title="Opens NCBI Primer-BLAST in a new tab with this sequence and every setting filled in, ready to submit. It will pause once to ask which genome hit is your intended target: tick the row for your gene and press Submit.">Open in Primer-BLAST &#8599;</button>` +
        `<button class="validate-btn" onclick="GC_copyRich()" title="Copies the sequence to the clipboard, ready to paste. Where the destination supports it — a document, an e-mail, a slide — the exon shading, the spacer highlight and the cut mark come with it; anywhere that takes only plain text it arrives as FASTA.">Copy as text</button>` +
        `<button class="validate-btn" onclick="GC_downloadFasta()" title="A FASTA file: flanks in lower case, spacer and PAM in upper case, positions in the header. Opens in Primer3, an aligner or any sequence editor.">Download FASTA</button>` +
        `<button class="validate-btn" onclick="GC_downloadGenBank()" title="A GenBank file with exon, spacer, PAM and cut-site features. Opens directly in SnapGene, Benchling, Geneious or ApE.">Download GenBank</button>` +
        `<button class="validate-btn" onclick="GC_copyImage()" title="Copies the annotated sequence as a picture, ready to paste into an e-mail, a document or a slide. With primers marked, the list of oligos comes with it.">Copy image</button>` +
        `<button class="validate-btn" onclick="GC_exportImage()" title="Save the annotated sequence as a figure: PNG, SVG, PDF, TIFF or a PowerPoint slide, at the width and resolution you choose.">Export image</button>` +
        `<button class="validate-btn" onclick="GC_aiExport()" title="Write a .json holding this guide, its genomic context and — if you paste them in — the Primer-BLAST candidates, each measured against the cut site. Attach it to an assistant and ask which pair to order.">Export for AI</button>` +
        `</div>` +
        `<p class="gcAlt">Primer-BLAST opens with everything filled in. It pauses once to ask which genome hit is your target &mdash; tick the row for your gene and press Submit. ` +
        `On the results page the graphical view is often blank for a pasted sequence, and the banner saying the primers may not be specific ` +
        `appears whenever the genome search finds anything at all: what matters is under each pair, where the intended product should be a ` +
        `perfect match and the unintended ones should carry mismatches, above all in the last few bases at the 3' end. ` +
        `To see where the primers you pick sit, paste them under <i>Test primers</i> below the sequence.</p>`

    html += _gcSeqHtml(v)

    html += `<div class="gcLegend">` +
        `<span><span class="gcSwatch gcSpacer"></span>spacer</span>` +
        `<span><span class="gcSwatch gcPam"></span>PAM</span>` +
        `<span><span class="gcSwatch gcCutSwatch"></span>cut site</span>` +
        `<span><span class="gcSwatch gcExonC"></span>exon (coding)</span>` +
        `<span><span class="gcSwatch gcExonU"></span>exon (UTR)</span>` +
        `<span><span class="gcSwatch"></span>intron / intergenic</span>` +
        `<span><span class="gcPrimerSwatch">acgt</span>primer</span>` +
        `</div>`

    html += _gcPrimerBoxHtml(v)
    html += _gcPbSettingsHtml(v)
    html += `<p class="gcFoot">Sequence and annotation from the UCSC Genome Browser API (${v.g.assembly}, ${tx ? tx.track : "RefSeq"}). ` +
            `Cut site assumes SpCas9, 3 nt from the PAM.</p>`

    _gcMessage(html)
}

// The sequence block: numbered lines, bases grouped in tens, features as
// spans. Runs of identical annotation share a span so the DOM stays small.
function _gcSeqHtml(v) {
    const perLine = window.innerWidth < 700 ? 30 : 60
    const cls = b => {
        const c = []
        if (b.spacer) c.push("gcSpacer")
        else if (b.pam) c.push("gcPam")
        if (b.exon) c.push(b.coding ? "gcExonC" : "gcExonU")
        return c.join(" ")
    }
    // Primer bases are underlined, and each primer is named just above its
    // first base, with an arrow for the way it points.
    const inPrimer = new Array(v.n).fill(false)
    const tagAt = new Map()
    for (const p of v.primerHits) {
        for (const h of p.hits) {
            for (var k = h.s; k < h.e; k++) inPrimer[k] = true
            if (!tagAt.has(h.s)) tagAt.set(h.s, h.dir === "fwd" ? `${p.label} \u2192` : `\u2190 ${p.label}`)
        }
    }
    var html = `<div class="gcSeq" id="gcSeq">`
    // Which row the cut falls on, so its line number can be set in the same
    // red. Seventeen rows of sequence look alike, and a mark three pixels wide
    // is only findable once you know which row to look along.
    var cutRow = -1
    for (var ci = 0; ci < v.n; ci++) if (v.bases[ci].cutAfter) { cutRow = Math.floor(ci / perLine); break }
    for (var start = 0; start < v.n; start += perLine) {
        const numCls = (start / perLine === cutRow) ? "gcNum gcNumCut" : "gcNum"
        var tagged = false
        for (var ti = start; ti < Math.min(v.n, start + perLine); ti++) if (tagAt.has(ti)) { tagged = true; break }
        html += `<div class="gcLine${tagged ? " gcLineTag" : ""}"><span class="${numCls}">${start + 1}</span><span class="gcBases">`
        var open = null
        for (var i = start; i < Math.min(v.n, start + perLine); i++) {
            const b = v.bases[i]
            const c = cls(b) + (inPrimer[i] ? " gcPrimer" : "")
            if (i > start && (i - start) % 10 === 0) {
                if (open !== null) { html += "</span>"; open = null }
                html += " "
            }
            if (tagAt.has(i)) {
                if (open !== null) { html += "</span>"; open = null }
                html += `<span class="gcPTag" data-label="${_escapeHtml(tagAt.get(i))}"></span>`
            }
            if (open !== c) {
                if (open !== null) html += "</span>"
                html += c ? `<span class="${c}">` : `<span>`
                open = c
            }
            html += (b.spacer || b.pam) ? b.base.toUpperCase() : b.base.toLowerCase()
            if (b.cutAfter) {
                html += `</span><span class="gcCut" title="Cas9 cut site"></span>`
                open = null
            }
        }
        if (open !== null) html += "</span>"
        html += `</span></div>`
    }
    return html + `</div>`
}

// =============================================================================
// Primers
// =============================================================================

// Primers the user has picked, typically from Primer-BLAST, pasted back to see
// where they land. Each is looked for on both strands of the window as it is
// shown. A primer for amplicon NGS usually carries an adapter tail that is not
// in the genome, so when the whole primer is not found the 3' end is tried
// alone, shortening down to 15 nt; it is the 3' end that has to match.

const _GC_IUPAC = { A: "A", C: "C", G: "G", T: "T", U: "T", R: "AG", Y: "CT", S: "CG", W: "AT", K: "GT", M: "AC",
                    B: "CGT", D: "AGT", H: "ACT", V: "ACG", N: "ACGT" }
const _GC_IUPAC_COMP = { A: "T", C: "G", G: "C", T: "A", U: "A", R: "Y", Y: "R", S: "S", W: "W", K: "M", M: "K",
                         B: "V", D: "H", H: "D", V: "B", N: "N" }
const _GC_PRIMER_MIN = 15

function _gcPrimerClean(s) {
    // Tolerates what a paste brings along: 5'- and -3' marks, spaces, line
    // breaks and numbering.
    return String(s || "").replace(/5'|3'|5′|3′/g, "").replace(/[\s\d\-–—.,;:]/g, "").toUpperCase()
}

function _gcPrimerIndexes(hay, needle) {
    const out = []
    outer: for (var i = 0; i + needle.length <= hay.length; i++) {
        for (var j = 0; j < needle.length; j++) if (_GC_IUPAC[needle[j]].indexOf(hay[i + j]) < 0) continue outer
        out.push(i)
    }
    return out
}

// Hits are 0-based, half-open [s, e) on the displayed sequence. "fwd" reads
// like the displayed strand and points right; "rev" anneals to it and points
// left.
function _gcPrimerFind(seq, primers, cutIdx, flipped) {
    const hay = seq.toUpperCase()
    const found = primers.map((p, idx) => {
        const clean = _gcPrimerClean(p.seq)
        const out = { idx: idx, label: String(p.label || "").trim(), clean: clean, hits: [], tail: 0, bad: null }
        if (!clean) return out
        const badChar = clean.split("").find(c => !_GC_IUPAC[c])
        if (badChar) { out.bad = `"${badChar}" is not a base`; return out }
        if (clean.length < _GC_PRIMER_MIN) { out.bad = `too short to place, under ${_GC_PRIMER_MIN} nt`; return out }
        for (var k = clean.length; k >= _GC_PRIMER_MIN; k--) {
            const part = clean.slice(clean.length - k)
            const rc = part.split("").reverse().map(c => _GC_IUPAC_COMP[c]).join("")
            const hits = _gcPrimerIndexes(hay, part).map(s => ({ s: s, e: s + k, dir: "fwd" }))
                .concat(_gcPrimerIndexes(hay, rc).map(s => ({ s: s, e: s + k, dir: "rev" })))
            if (hits.length) {
                out.hits = hits.sort((a, b) => a.s - b.s)
                out.tail = clean.length - k
                break
            }
        }
        // Bases between the primer's 3' end and the cut, negative if it covers it.
        for (const h of out.hits) {
            h.toCut = h.dir === "fwd" ? cutIdx - (h.e - 1) : h.s - (cutIdx + 1)
        }
        if (out.hits.length) out.sense = (out.hits[0].dir === "fwd") !== !!flipped ? "fw" : "rev"
        return out
    })
    // A primer left unnamed takes the ordering name, primer_hTP53_1_fw and
    // _rev, numbered on from the second of each.
    const base = _gcOligoBase()
    const seen = { fw: 0, rev: 0 }
    for (const p of found) {
        p.auto = null
        if (p.sense && !p.bad) {
            seen[p.sense]++
            p.auto = `primer_${base}_${p.sense}${seen[p.sense] > 1 ? seen[p.sense] : ""}`
        }
        if (!p.label) p.label = p.auto || `Primer ${p.idx + 1}`
    }
    return found
}

// hTP53_1 for the first TP53 guide in a human library, mTrp53_2 in a mouse
// one. The number is the guide's own, from its ID; a guide without one (the
// full library output) goes unnumbered rather than guessed.
function _gcOligoBase() {
    const cur = _GC.current
    if (!cur) return ""
    const prefix = cur.species === "mouse" ? "m" : cur.species === "human" ? "h" : ""
    const sym = String(cur.symbol || "").replace(/[^A-Za-z0-9.-]/g, "")
    const num = _gcOligoNum()
    return `${prefix}${sym}${num ? "_" + num : ""}`
}

// The guide's number in the names: what the user typed, else the number in
// the guide's ID. Cleared to nothing, the names go unnumbered.
function _gcOligoNum() {
    const cur = _GC.current
    if (!cur) return ""
    if (_GC.oligoNum.has(cur.pKey)) return _GC.oligoNum.get(cur.pKey)
    const m = /_(\d+)$/.exec(String(cur.guideId || ""))
    return m ? m[1] : ""
}

function GC_oligoNumInput(value) {
    if (!_gcReady()) return
    _GC.oligoNum.set(_GC.current.pKey, String(value).replace(/[^A-Za-z0-9]/g, ""))
    _gcPrimerRefresh()
}

function _gcOligoNamesText() {
    const b = _gcOligoBase()
    return `sgRNA_${b}, primer_${b}_fw, primer_${b}_rev`
}

// Everything to order, in one list: the guide and every primer that was found.
function _gcOligos(v) {
    const pairs = _gcPrimerPairs(v)
    const rows = [{
        name: `sgRNA_${_gcOligoBase()}`, seq: v.cur.site.spacer, kind: "sgRNA spacer",
        note: `${v.g.assembly} ${v.site.chrom}, cut between ${v.cutAfter} and ${v.cutAfter + 1} of this window`
    }]
    for (const p of v.primerHits) {
        if (!p.hits.length) continue
        const h = p.hits[0]
        const pair = pairs.find(pr => pr.f === p || pr.r === p)
        rows.push({
            name: p.label, seq: p.clean, kind: p.sense === "fw" ? "forward primer" : "reverse primer",
            note: `${h.s + 1}-${h.e}, 3' end ${h.toCut < 0 ? "over the cut" : h.toCut + " bp from the cut"}` +
                  (p.tail ? `, ${p.tail} nt 5' tail` : "") +
                  (p.hits.length > 1 ? `, found ${p.hits.length} times` : "") +
                  (pair ? `, ${pair.size} bp product` : "")
        })
    }
    return rows
}

function GC_downloadOligos() {
    if (!_gcReady()) return
    const v = _gcView()
    const rows = [["Name", "Sequence (5'-3')", "Length (nt)", "Type", "Notes"]]
        .concat(_gcOligos(v).map(o => [o.name, o.seq, String(o.seq.length), o.kind, o.note]))
    const name = `${String(v.cur.guideId).replace(/[^A-Za-z0-9_.-]/g, "_")} oligos.xlsx`
    XLSX_build([{ name: "Oligos", rows: rows }]).then(blob => _downloadBlob(blob, name))
}

// The pairs that would make a product: a primer found once pointing right,
// upstream of one found once pointing left.
function _gcPrimerPairs(v) {
    const single = v.primerHits.filter(p => p.hits.length === 1)
    const pairs = []
    for (const f of single) {
        const fh = f.hits[0]
        if (fh.dir !== "fwd") continue
        for (const r of single) {
            const rh = r.hits[0]
            if (rh.dir !== "rev" || rh.e <= fh.s) continue
            const size = rh.e - fh.s + f.tail + r.tail
            const cutAt = v.cutAfter - fh.s + f.tail     // bases from the forward primer's 5' end to the cut
            const spansCut = fh.s < v.cutAfter && rh.e > v.cutAfter
            pairs.push({ f: f, r: r, size: size, cutAt: spansCut ? cutAt : null })
        }
    }
    return pairs
}

function _gcPrimerSummary(v) {
    return v.primerHits.filter(p => p.hits.length).map(p =>
        `${p.label} ${p.hits.map(h => `${h.s + 1}-${h.e} ${h.dir === "fwd" ? "\u2192" : "\u2190"}`).join(", ")}`).join("; ")
}

function _gcPrimerReportHtml(v) {
    const lines = []
    for (const p of v.primerHits) {
        if (!p.clean) continue
        const name = `<b>${_escapeHtml(p.label)}</b>`
        if (p.bad) { lines.push(`<li class="gcPrimerMiss">${name}: ${_escapeHtml(p.bad)}.</li>`); continue }
        if (!p.hits.length) {
            lines.push(`<li class="gcPrimerMiss">${name} (${p.clean.length} nt): not in this window on either strand, ` +
                `not even its last ${_GC_PRIMER_MIN} bases. Check the sequence, or widen the flank.</li>`)
            continue
        }
        const where = p.hits.map(h => {
            const cut = h.toCut < 0
                ? `<span class="gcPrimerMiss">covers the cut site</span>`
                : `3' end ${h.toCut} bp ${h.dir === "fwd" ? "before" : "after"} the cut`
            return `${h.s + 1}–${h.e}, ${h.dir === "fwd" ? "forward &rarr;" : "&larr; reverse"}, ${cut}`
        }).join("; ")
        var text = `${name} (${p.clean.length} nt): ${where}`
        if (p.hits.length > 1) text += `. <span class="gcPrimerMiss">Found ${p.hits.length} times in this window.</span>`
        if (p.tail) text += `. Only the 3'-most ${p.clean.length - p.tail} nt are here; the ${p.tail} nt at the 5' end are a tail, not genome.`
        lines.push(`<li>${text}</li>`)
    }
    for (const pr of _gcPrimerPairs(v)) {
        lines.push(`<li class="gcPrimerPair">${_escapeHtml(pr.f.label)} + ${_escapeHtml(pr.r.label)}: ` +
            `${pr.size} bp product` +
            (pr.cutAt != null ? `, cut ${pr.cutAt} bp in from the forward primer's 5' end (${Math.round(100 * pr.cutAt / pr.size)}% of the way along)` : `, not spanning the cut`) +
            `.</li>`)
    }
    return lines.length ? `<ul class="gcPrimerReport">${lines.join("")}</ul>` : ""
}

function _gcPrimerBoxHtml(v) {
    const rows = v.cur.primers.map((p, i) =>
        `<div class="gcPrimerRow">` +
        `<input type="text" class="gcPrimerLabel" value="${_escapeHtml(p.label)}" placeholder="Name (optional)" ` +
        `title="Left blank, the primer is named after the guide, fw or rev by the strand it matches." ` +
        `aria-label="Primer name" oninput="GC_primerInput(${i}, 'label', this.value)">` +
        `<input type="text" class="gcPrimerSeq" value="${_escapeHtml(p.seq)}" placeholder="5'-sequence-3'" spellcheck="false" autocomplete="off" ` +
        `aria-label="Primer sequence" oninput="GC_primerInput(${i}, 'seq', this.value)">` +
        `<button type="button" class="gcStep" onclick="GC_primerRemove(${i})" title="Remove this primer">&times;</button>` +
        `</div>`).join("")
    const n = v.primerHits.filter(p => p.hits.length).length
    return `<details class="gcPb gcPrimers" id="gcPrimerBox"${v.cur.primersOpen ? " open" : ""} ontoggle="_GC.current.primersOpen = this.open">` +
        `<summary>Test primers${n ? ` (${n} marked)` : ""}</summary>` +
        `<p class="gcPbNote">Paste each primer 5'&rarr;3', for instance the pair Primer-BLAST suggests. It is looked for on both strands and underlined in the sequence above. ` +
        `A primer left unnamed is named after the guide, fw or rev by the strand it matches.</p>` +
        `<div class="gcPrimerRow gcOligoNumRow"><label for="gcOligoNum">Guide number in names</label>` +
        `<input type="text" id="gcOligoNum" value="${_escapeHtml(_gcOligoNum())}" placeholder="none" spellcheck="false" autocomplete="off" ` +
        `title="The number the guide and its primers carry in their names, for instance the guide's number in your own list. Clear it to leave the names unnumbered." ` +
        `oninput="GC_oligoNumInput(this.value)">` +
        `<span class="gcHint" id="gcOligoNames">${_escapeHtml(_gcOligoNamesText())}</span></div>` +
        rows +
        `<div class="gcPrimerBtns"><button type="button" class="validate-btn gcPrimerAdd" onclick="GC_primerAdd()">+ Add primer</button>` +
        `<button type="button" class="validate-btn gcPrimerAdd" onclick="GC_downloadOligos()" title="An Excel table of the sgRNA and every primer found, with ordering names, sequences, lengths and positions.">Download oligo table</button></div>` +
        `<div id="gcPrimerReport">${_gcPrimerReportHtml(v)}</div>` +
        `</details>`
}

// Typing redraws only the sequence and the report, so the box being typed in
// keeps its focus.
function _gcPrimerRefresh() {
    if (!_gcReady()) return
    const v = _gcView()
    const seqEl = document.getElementById("gcSeq")
    if (seqEl) {
        const scroll = seqEl.scrollLeft
        seqEl.outerHTML = _gcSeqHtml(v)
        document.getElementById("gcSeq").scrollLeft = scroll
    }
    const rep = document.getElementById("gcPrimerReport")
    if (rep) rep.innerHTML = _gcPrimerReportHtml(v)
    const sum = document.querySelector("#gcPrimerBox > summary")
    const n = v.primerHits.filter(p => p.hits.length).length
    if (sum) sum.textContent = `Test primers${n ? ` (${n} marked)` : ""}`
    const names = document.getElementById("gcOligoNames")
    if (names) names.textContent = _gcOligoNamesText()
}

function GC_primerInput(i, field, value) {
    if (!_gcReady() || !_GC.current.primers[i]) return
    _GC.current.primers[i][field] = value
    _gcPrimerRefresh()
}

function _gcPrimerRedrawBox() {
    const box = document.getElementById("gcPrimerBox")
    if (box) box.outerHTML = _gcPrimerBoxHtml(_gcView())
    _gcPrimerRefresh()
}

function GC_primerAdd() {
    if (!_gcReady()) return
    _GC.current.primers.push({ label: "", seq: "" })
    _gcPrimerRedrawBox()
    const labels = document.querySelectorAll("#gcPrimerBox .gcPrimerLabel")
    if (labels.length) labels[labels.length - 1].focus()
}

function GC_primerRemove(i) {
    if (!_gcReady()) return
    const list = _GC.current.primers
    list.splice(i, 1)
    if (!list.length) list.push({ label: "", seq: "" })
    _gcPrimerRedrawBox()
}

// =============================================================================
// Outputs
// =============================================================================

function _gcFastaHeader(v) {
    const cur = v.cur
    const tx = cur.tx
    const parts = [
        `${cur.guideId}`,
        `${v.g.assembly} ${v.regionPlain} (${v.viewStrand} strand)`,
        `spacer ${v.spacerR.start}-${v.spacerR.end}`,
        `PAM ${v.pamR.start}-${v.pamR.end}`,
        `cut between ${v.cutAfter} and ${v.cutAfter + 1}`
    ]
    if (v.viewStrand !== cur.site.strand) parts.push("spacer shown as reverse complement")
    if (tx) {
        const ex = v.exonRanges.map(r => `exon ${r.b.exon} ${r.start}-${r.end} (${r.b.coding ? "coding" : "UTR"})`)
        parts.push(`${tx.gene} ${tx.name}` + (ex.length ? `: ${ex.join(", ")}` : ": no exon in window"))
    }
    parts.push("Green Listed")
    return ">" + parts.join(" | ")
}

function GC_fastaText() {
    const v = _gcView()
    return _gcFastaHeader(v) + "\n" + (v.seq.match(/.{1,60}/g) || []).join("\n") + "\n"
}

// Written to a file rather than the clipboard. FASTA is something a tool
// reads, not something anyone wants pasted into a message: the places it
// goes — Primer3, an aligner, a sequence editor — all take a file, and the
// two other formats that go to a file sit beside it now.
function GC_downloadFasta() {
    if (!_gcReady()) return
    const cur = _GC.current
    const name = `${String(cur.guideId).replace(/[^A-Za-z0-9_.-]/g, "_")} context.fasta`
    _downloadBlob(new Blob([GC_fastaText()], { type: "text/plain;charset=utf-8" }), name)
}

// HTML with inline styles, since a word processor keeps those and drops
// classes. A plain-text copy of the FASTA goes on the clipboard beside it, so
// a paste into something that takes no formatting still gets the sequence.
function GC_copyRich() {
    if (!_gcReady()) return
    const v = _gcView()
    const style = b => {
        var s = "font-family:Consolas,Menlo,monospace;"
        if (b.spacer) s += "background:#bbf7d0;font-weight:bold;"
        else if (b.pam) s += "background:#fecaca;font-weight:bold;"
        else if (b.exon) s += b.coding ? "background:#dbeafe;" : "background:#ede9fe;"
        // The spacer and PAM cover the exon shading; a bar under them keeps
        // where the exon ends visible.
        if ((b.spacer || b.pam) && b.exon) s += b.coding ? "border-bottom:3px solid #60a5fa;" : "border-bottom:3px solid #a78bfa;"
        return s
    }
    const inPrimer = new Array(v.n).fill(false)
    for (const p of v.primerHits) for (const h of p.hits) for (var k = h.s; k < h.e; k++) inPrimer[k] = true
    // One unbroken run of bases rather than numbered 60-base lines: the fixed
    // breaks survive the paste as hard line ends, which cannot be reflowed and
    // leave stray characters behind if the sequence is copied onward. Word
    // wraps the run to the page instead.
    var html = `<p style="font-family:Consolas,Menlo,monospace;font-size:10pt">${_escapeHtml(_gcFastaHeader(v))}</p>` +
               `<p style="font-family:Consolas,Menlo,monospace;font-size:10pt;word-wrap:break-word;word-break:break-all;overflow-wrap:break-word">`
    v.bases.forEach((b, i) => {
        const ch = (b.spacer || b.pam) ? b.base.toUpperCase() : b.base.toLowerCase()
        html += `<span style="${style(b)}${inPrimer[i] ? "text-decoration:underline;text-decoration-color:#ea580c;color:#9a3412;" : ""}">${ch}</span>`
        if (b.cutAfter) html += `<span style="color:#dc2626;font-weight:bold">|</span>`
    })
    html += `</p><p style="font-size:9pt">Green: spacer. Red: PAM. Blue: coding exon. Violet: UTR exon; a bar under the spacer or PAM marks the part that is exon. | marks the Cas9 cut site.` +
        (v.primerHits.some(p => p.hits.length) ? ` Underlined: ${_escapeHtml(_gcPrimerSummary(v))}.` : "") + `</p>`
    if (v.primerHits.some(p => p.hits.length)) {
        const td = "border:1px solid #d1d5db;padding:2px 6px;font-size:9pt;"
        html += `<table style="border-collapse:collapse"><tr>` +
            ["Name", "Sequence (5'-3')", "nt", "Type"].map(h => `<th style="${td}text-align:left">${h}</th>`).join("") + `</tr>` +
            _gcOligos(v).map(o => `<tr><td style="${td}">${_escapeHtml(o.name)}</td>` +
                `<td style="${td}font-family:Consolas,Menlo,monospace">${o.seq}</td><td style="${td}">${o.seq.length}</td><td style="${td}">${o.kind}</td></tr>`).join("") +
            `</table>`
    }
    _gcCopy(GC_fastaText(), html, "Copied — paste into a document, an e-mail or a slide")
}

function GC_genBankText() {
    const v = _gcView()
    const cur = v.cur
    const tx = cur.tx
    const date = _gcGbDate(new Date())
    const name = String(cur.guideId).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 16)
    const lines = []
    lines.push(`LOCUS       ${name.padEnd(16)} ${String(v.n).padStart(11)} bp    DNA     linear   UNA ${date}`)
    lines.push(`DEFINITION  Genomic context of sgRNA ${cur.guideId} (${cur.spacer}), ${v.g.assembly} ${v.regionPlain}, ${v.viewStrand} strand.`)
    lines.push(`ACCESSION   ${name}`)
    lines.push(`VERSION     ${name}`)
    lines.push(`SOURCE      ${v.g.organism}`)
    lines.push(`  ORGANISM  ${v.g.organism}`)
    lines.push(`            .`)
    lines.push(`COMMENT     Generated by Green Listed (greenlisted.cmm.se) from the UCSC Genome Browser API.`)
    lines.push(`            Cut site assumes SpCas9, 3 nt from the PAM.`)
    lines.push(`FEATURES             Location/Qualifiers`)
    const feat = (key, loc, quals) => {
        lines.push(`     ${key.padEnd(16)}${loc}`)
        for (const q of quals) lines.push(`                     ${q}`)
    }
    const loc = (start, end, strand) => strand === v.viewStrand ? `${start}..${end}` : `complement(${start}..${end})`
    feat("source", `1..${v.n}`, [
        `/organism="${v.g.organism}"`,
        `/mol_type="genomic DNA"`,
        `/chromosome="${v.chrom.replace(/^chr/, "")}"`,
        `/note="${v.g.assembly} ${v.regionPlain} (${v.viewStrand} strand)"`
    ])
    if (tx) {
        for (const r of v.exonRanges) {
            feat("exon", loc(r.start, r.end, tx.strand), [
                `/gene="${tx.gene}"`,
                `/number=${r.b.exon}`,
                `/note="${tx.name} exon ${r.b.exon}, ${r.b.coding ? "coding" : "UTR"}"`,
                `/label="${tx.gene} exon ${r.b.exon}"`
            ])
        }
    }
    feat("misc_feature", loc(v.spacerR.start, v.spacerR.end, cur.site.strand), [
        `/label="sgRNA ${cur.guideId}"`,
        `/note="spacer 5'-${cur.site.spacer}-3'"`
    ])
    feat("misc_feature", loc(v.pamR.start, v.pamR.end, cur.site.strand), [
        `/label="PAM"`,
        `/note="NGG"`
    ])
    feat("misc_feature", `${v.cutAfter}^${v.cutAfter + 1}`, [
        `/label="Cas9 cut site"`
    ])
    for (const p of v.primerHits) {
        for (const h of p.hits) {
            feat("primer_bind", h.dir === "fwd" ? `${h.s + 1}..${h.e}` : `complement(${h.s + 1}..${h.e})`, [
                `/label="${p.label.replace(/"/g, "'")}"`,
                `/note="5'-${p.clean}-3'${p.tail ? `, ${p.tail} nt 5' tail not in this sequence` : ""}"`
            ])
        }
    }
    lines.push("ORIGIN")
    const seq = v.seq.toLowerCase()
    for (var i = 0; i < seq.length; i += 60) {
        const chunk = seq.slice(i, i + 60).match(/.{1,10}/g).join(" ")
        lines.push(`${String(i + 1).padStart(9)} ${chunk}`)
    }
    lines.push("//")
    return lines.join("\n") + "\n"
}

function _gcGbDate(d) {
    const months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]
    return `${String(d.getDate()).padStart(2, "0")}-${months[d.getMonth()]}-${d.getFullYear()}`
}

function GC_downloadGenBank() {
    if (!_gcReady()) return
    const cur = _GC.current
    const text = GC_genBankText()
    const name = `${String(cur.guideId).replace(/[^A-Za-z0-9_.-]/g, "_")} context.gb`
    _downloadBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), name)
}

// Where each primer may sit, derived from the cut and the clearance the user
// wants around it. Returned for both the URL and the panel, so the numbers on
// screen are the ones actually sent.
function _gcPrimerWindows(v) {
    const pb = _gcPbLoad()
    const minDist = Math.max(0, parseInt(pb.minDist, 10) || 0)
    const fwdEnd = v.cutAfter - minDist
    const revStart = v.cutAfter + 1 + minDist
    return {
        minDist: minDist,
        fwdStart: 1, fwdEnd: fwdEnd,
        revStart: revStart, revEnd: v.n,
        // How much room each primer actually has to land in.
        fwdRoom: fwdEnd,
        revRoom: v.n - revStart + 1
    }
}

// The smallest flank that leaves `room` bp for each primer outside `minDist`.
function _gcFlankFor(v, minDist, room) {
    // cutAfter sits `flank + spacerLen - 3` into the sequence in guide
    // orientation, and the reverse side mirrors it; solving either for the
    // flank gives the same figure, so the larger of the two margins governs.
    const lead = v.cutAfter - v.cur.flank
    return Math.max(_GC_FLANK_MIN, minDist + room - lead + 3)
}

// The sequence goes in as plain bases; Primer-BLAST reads GET parameters for
// every field set here (checked against the live form).
// Everything Primer-BLAST is told, built once so the two routes below cannot
// drift apart. Returns null, having explained itself, when the window cannot
// hold primers.
function _gcPrimerBlastParams() {
    if (!_gcReady()) return null
    const v = _gcView()
    const pb = _gcPbLoad()
    const w = _gcPrimerWindows(v)
    const fwdEnd = w.fwdEnd
    const revStart = w.revStart
    if (w.fwdRoom < 40 || w.revRoom < 40) {
        const need = _gcFlankFor(v, w.minDist, 100)
        alert(`A ${v.n} bp sequence leaves too little room for primers when ${w.minDist} bp is kept clear on each side of the cut ` +
              `(${Math.max(0, w.fwdRoom)} bp before it, ${Math.max(0, w.revRoom)} bp after).\n\n` +
              `Raise the flank to about ${need} bp each side, or reduce the clearance.`)
        return null
    }
    const p = new URLSearchParams()
    // Upper case, always. The panel writes the flanks in lower case and the
    // spacer and PAM in upper, which is a reading convention of the panel and
    // nothing to do with the request — but lower case means soft-masked to
    // NCBI's tools, and Primer-BLAST carries a lowercase-masking option that
    // refuses a primer whose 3' end sits on a masked base. Sending the display
    // form was asking it to interpret our typography.
    p.set("INPUT_SEQUENCE", String(v.seq).toUpperCase())
    p.set("PRIMER5_START", "1")
    p.set("PRIMER5_END", String(fwdEnd))
    p.set("PRIMER3_START", String(revStart))
    p.set("PRIMER3_END", String(v.n))
    p.set("ORGANISM", v.g.organism)
    p.set("PRIMER_SPECIFICITY_DATABASE", pb.db)
    p.set("SEARCH_SPECIFIC_PRIMER", "on")

    // No USER_SEQLOC here. It is what would answer the "which of these hits
    // did you mean" question in advance, but the form page discards it, and
    // the only way to make it stick is to bypass the form, which costs far
    // more time than the question does.

    const num = (key, val) => { if (val !== "" && val != null && !isNaN(Number(val))) p.set(key, String(val)) }
    num("PRIMER_PRODUCT_MIN", pb.productMin)
    // Left blank this becomes 1000, which is shorter than the template and
    // silently bars any pair spanning the whole window. Default it to the
    // window instead, so the full sequence is usable.
    num("PRIMER_PRODUCT_MAX", (pb.productMax === "" || pb.productMax == null) ? v.n : pb.productMax)
    num("PRIMER_NUM_RETURN", pb.numReturn)
    num("PRIMER_MIN_TM", pb.tmMin)
    num("PRIMER_OPT_TM", pb.tmOpt)
    num("PRIMER_MAX_TM", pb.tmMax)
    num("PRIMER_MAX_DIFF_TM", pb.tmDiff)
    num("PRIMER_MIN_SIZE", pb.sizeMin)
    num("PRIMER_OPT_SIZE", pb.sizeOpt)
    num("PRIMER_MAX_SIZE", pb.sizeMax)
    num("PRIMER_MIN_GC", pb.gcMin)
    num("PRIMER_MAX_GC", pb.gcMax)
    return p
}

// The same settings, but shown on Primer-BLAST's own form rather than run, so
// what the app asked for can be read, changed, and learned from. This route
// necessarily meets the "which of these hits did you mean" step, because the
// form page is exactly what discards the answer to it — so say so rather than
// let it come as a surprise.
function GC_openPrimerBlastForm() {
    const p = _gcPrimerBlastParams()
    if (!p) return
    window.open(`${_GC_PB_FORM_URL}?${p.toString()}`, "_blank", "noopener")
}


// -----------------------------------------------------------------------------
// Primer-BLAST settings
// -----------------------------------------------------------------------------

function _gcPbLoad() {
    if (_GC.pb) return _GC.pb
    var stored = null
    try { stored = JSON.parse(localStorage.getItem(_GC_PB_STORE) || "null") } catch (e) { stored = null }
    if (!stored || stored._v !== _GC_PB_VERSION) stored = null
    _GC.pb = Object.assign({}, _GC_PB_DEFAULTS, stored || {})
    delete _GC.pb._v
    return _GC.pb
}

function GC_pbChange(key, value) {
    const pb = _gcPbLoad()
    pb[key] = value
    const toStore = Object.assign({}, pb, { _v: _GC_PB_VERSION })
    try { localStorage.setItem(_GC_PB_STORE, JSON.stringify(toStore)) } catch (e) { /* private mode: settings last the session */ }
}

function GC_pbReset() {
    _GC.pb = Object.assign({}, _GC_PB_DEFAULTS)
    try { localStorage.removeItem(_GC_PB_STORE) } catch (e) { /* nothing stored */ }
    if (_GC.current && _GC.current.plusBases) _gcShow()
}

function _gcPbSettingsHtml(v) {
    const pb = _gcPbLoad()
    const changed = Object.keys(_GC_PB_DEFAULTS).some(k => String(pb[k]) !== String(_GC_PB_DEFAULTS[k]))
    const num = (key, label, title, step) => {
        // The product ceiling defaults to this window rather than to
        // Primer-BLAST's 1000, so the placeholder has to say so.
        const stock = (key === "productMax") ? v.n : _GC_PB_STOCK[key]
        const ph = stock == null ? "" : ` placeholder="${stock}"`
        const tip = stock == null ? title : `${title} Leave blank for Primer-BLAST's own default of ${stock}.`
        return `<label title="${_escapeHtml(tip)}">${label} <input type="number" step="${step || 1}"${ph} value="${_escapeHtml(pb[key])}" onchange="GC_pbChange('${key}', this.value)"></label>`
    }
    // The windows are computed from the flank, so they are shown rather than
    // typed — otherwise the panel would state a range the link no longer uses.
    const w = _gcPrimerWindows(v)
    const windowLine = (w.fwdRoom < 1 || w.revRoom < 1)
        ? `<span class="gcPbComputed gcPbBad">No usable window at this flank.</span>`
        : `<span class="gcPbComputed">With the current ${v.cur.flank} bp flank: forward primer in ` +
          `<b>${w.fwdStart}–${w.fwdEnd}</b>, reverse in <b>${w.revStart}–${w.revEnd}</b> of ${v.n} bp. ` +
          `Changing the flank moves both.</span>`
    return `<details class="gcPb" ${(_GC.pbOpen || changed) ? "open" : ""} ontoggle="_GC.pbOpen = this.open">` +
        `<summary>Primer-BLAST settings${changed ? " (customized)" : ""}</summary>` +
        `<p class="gcPbNote">Sent along with the sequence when you open Primer-BLAST, together with the organism (${_escapeHtml(_GC_GENOMES[_GC.current.species].organism)}) and this window's genomic position, so it checks specificity against the genome and goes straight to designing rather than first asking you which hit was the intended target. ` +
        `Four things depart from Primer-BLAST's own settings: the product size, 500 to 800 bp for a Sanger readout so the cut lands where a trace reads best rather than at the far end of a long product; the primer windows, worked out from the cut; the number of pairs returned, 5 rather than 10, which is quicker to run and to read; and, if you clear the maximum, it becomes the length of this window rather than Primer-BLAST's 1000, so a pair may span all of it. ` +
        `Every other box is left blank on purpose — Primer-BLAST fills those with its own documented defaults, shown in gray inside each box. ` +
        `That meets the ICE (400–800 bp, primers ≥150 bp from the cut) and TIDE (500–1500 bp, cut ~200 bp into the read) guidance. Anything you type here is remembered in this browser.</p>` +
        `<div class="gcPbGrid">` +
        num("minDist", "Keep primers clear of the cut", "Neither primer may sit closer than this to the cut site, so an indel cannot land under a primer and the trace has settled before the edit. ICE asks for 150 bp or more; TIDE prefers the cut about 200 bp into the read and needs at least 100 bp before it for alignment. The primer windows are worked out from this and the flank, so they follow whatever flank you choose.", 10) + `<span class="gcUnit">bp each side</span>` +
        windowLine +
        `<span class="gcPbHead">Product size</span>` + num("productMin", "min", "PCR product size minimum") + num("productMax", "max", "PCR product size maximum") +
        `<span class="gcPbHead">Primer Tm</span>` + num("tmMin", "min", "Primer melting temperature, minimum", 0.5) + num("tmOpt", "opt", "Primer melting temperature, optimum", 0.5) + num("tmMax", "max", "Primer melting temperature, maximum", 0.5) + num("tmDiff", "max diff", "Maximum Tm difference between the two primers", 0.5) +
        `<span class="gcPbHead">Primer length</span>` + num("sizeMin", "min", "Primer length, minimum") + num("sizeOpt", "opt", "Primer length, optimum") + num("sizeMax", "max", "Primer length, maximum") +
        `<span class="gcPbHead">GC %</span>` + num("gcMin", "min", "Primer GC content minimum, percent") + num("gcMax", "max", "Primer GC content maximum, percent") +
        `<span class="gcPbHead">Primers to return</span>` + num("numReturn", "", "How many primer pairs Primer-BLAST reports") +
        `<span class="gcPbHead">Specificity check</span><label class="gcPbWide"><select onchange="GC_pbChange('db', this.value)">` +
        _GC_PB_DBS.map(d => `<option value="${d.value}" ${pb.db === d.value ? "selected" : ""}>${d.label}</option>`).join("") +
        `</select></label>` +
        `</div>` +
        `<div class="gcRow"><button class="validate-btn" onclick="GC_pbReset()">Reset to defaults</button></div>` +
        `</details>`
}

// -----------------------------------------------------------------------------
// Clipboard
// -----------------------------------------------------------------------------

// Text first through the synchronous route, which needs no permission; the
// rich copy needs the Clipboard API. If everything fails the FASTA is shown
// selected in a box so it can still be copied by hand.
function _gcCopy(text, html, okMessage) {
    const status = document.getElementById("gcCopyStatus") || (() => {
        const el = document.createElement("div")
        el.id = "gcCopyStatus"
        el.className = "gcCopyStatus"
        const actions = document.querySelector("#gcBody .gcActions")
        if (actions) actions.after(el)
        return el
    })()
    const ok = () => { status.textContent = okMessage; status.className = "gcCopyStatus" }
    const failed = () => {
        status.className = "gcCopyStatus gcCopyFailed"
        status.innerHTML = `Could not copy automatically — select the text below and press Ctrl/Cmd+C.<br><textarea readonly class="gcFallback"></textarea>`
        const ta = status.querySelector("textarea")
        ta.value = text
        ta.focus()
        ta.select()
    }

    if (html && navigator.clipboard && window.ClipboardItem) {
        var settled = false
        const finish = good => { if (!settled) { settled = true; good ? ok() : failed() } }
        try {
            const item = new ClipboardItem({
                "text/html": new Blob([html], { type: "text/html" }),
                "text/plain": new Blob([text], { type: "text/plain" })
            })
            navigator.clipboard.write([item]).then(() => finish(true), () => finish(false))
            setTimeout(() => finish(false), 1500)
        } catch (e) { finish(false) }
        return
    }

    try {
        const ta = document.createElement("textarea")
        ta.value = text
        ta.setAttribute("readonly", "")
        ta.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0;"
        document.body.appendChild(ta)
        ta.select()
        ta.setSelectionRange(0, text.length)
        const copied = document.execCommand("copy")
        document.body.removeChild(ta)
        if (copied) { ok(); return }
    } catch (e) { /* fall through */ }

    if (navigator.clipboard && navigator.clipboard.writeText) {
        var done = false
        const fin = good => { if (!done) { done = true; good ? ok() : failed() } }
        navigator.clipboard.writeText(text).then(() => fin(true), () => fin(false))
        setTimeout(() => fin(false), 1500)
    } else {
        failed()
    }
}

// =============================================================================
// Methods text
// =============================================================================

const _GC_METH_REF = {
    label: "UCSC Genome Browser",
    text: "Lee CM, Barber GP, Casper J, Clawson H, Diekhans M, Gonzalez JN, Hinrichs AS, Lee BT, Nassar LR, " +
          "Powell CC, Raney BJ, Rosenbloom KR, Schmelter D, Speir ML, Zweig AS, Haussler D, Haeussler M, " +
          "Kuhn RM, Kent WJ. UCSC Genome Browser enters 20th year. Nucleic Acids Res. 2020;48(D1):D756-D761. " +
          "doi: 10.1093/nar/gkz1012. REST API: https://api.genome.ucsc.edu"
}

// A sentence for the design methods, only when a context was actually looked
// up during the current run.
function GC_methodsSentence() {
    if (!_GC.usedThisRun || !_GC.current) return null
    const g = _GC_GENOMES[_GC.current.species]
    return `Genomic sequence flanking selected sgRNAs, with RefSeq Select exon annotation, was retrieved from the ` +
           `UCSC Genome Browser (${g.assembly}) through its REST API (Lee et al. 2020) for the design of ` +
           `PCR primers around the predicted cut site.`
}

function GC_methodsReference() {
    return _GC.usedThisRun ? _GC_METH_REF : null
}
