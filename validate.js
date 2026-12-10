//
// GRNA 2.0 - Validate sgRNA Module
//
// Provides reverse lookup: sgRNA sequence → gene/library
// Loads species-specific pre-compiled index files and searches them
//

var _validateState = {
    indexMapHuman: null,      // Map<sgRNA → [{library, symbol, geneId, scores}]>
    indexMapMouse: null,
    humanLoaded: false,
    mouseLoaded: false,
    activeSpecies: null,      // "human", "mouse" or "both"
    isValidateMode: false,
    resultsOutput: "",
    notFoundOutput: "",
    lastFound: 0,             // rows found in the last run; decides which list opens first
    notFoundList: [],         // the sequences of the last run that no library holds
    vgsSearched: {}           // per not-found sequence, the gene and genome last searched
}

async function VAL_loadIndex(species) {
    if (species === "human" && _validateState.humanLoaded) return
    if (species === "mouse" && _validateState.mouseLoaded) return

    const filename = species === "human"
        ? "libraries/sgRNA_validation_index_human.txt"
        : "libraries/sgRNA_validation_index_mouse.txt"

    const text = await FH_fetchTextFile(filename)
    const lines = text.split("\n")
    const map = new Map()

    // Skip header and comment lines
    for (var i = 0; i < lines.length; i++) {
        const line = lines[i].trim()
        if (!line || line.startsWith("#") || line.startsWith("sgRNA Sequence")) continue
        const cols = line.split("\t")
        const sgrna = cols[0].toUpperCase()
        const entry = {
            library: cols[1] || "",
            symbol: cols[2] || "",
            geneId: cols[3] || "",
            scores: cols[4] || ""
        }
        if (map.has(sgrna)) {
            map.get(sgrna).push(entry)
        } else {
            map.set(sgrna, [entry])
        }
    }

    if (species === "human") {
        _validateState.indexMapHuman = map
        _validateState.humanLoaded = true
    } else {
        _validateState.indexMapMouse = map
        _validateState.mouseLoaded = true
    }
}

// The indexes a run searches. "both" looks in the human and the mouse one,
// for a guide that may come from either, or to see whether it sits in a
// region conserved between the two.
function VAL_speciesList(species) {
    return species === "both" ? ["human", "mouse"] : [species]
}

function VAL_search(sgRNAList) {
    const list = VAL_speciesList(_validateState.activeSpecies)
    const maps = list.map(sp => [sp, sp === "human" ? _validateState.indexMapHuman : _validateState.indexMapMouse])

    const found = []
    const notFound = []

    for (const seq of sgRNAList) {
        const key = seq.toUpperCase()
        var hit = false
        for (const [sp, map] of maps) {
            if (!map.has(key)) continue
            hit = true
            for (const entry of map.get(key)) {
                found.push({
                    sgRNA: seq,
                    species: sp,
                    library: entry.library,
                    symbol: entry.symbol,
                    geneId: entry.geneId,
                    scores: entry.scores
                })
            }
        }
        if (!hit) notFound.push(seq)
    }
    return { found, notFound }
}

function VAL_createResultsOutput(results) {
    var out = "# Sequences identified as top picks in libraries extracted from https://www.addgene.org/pooled-library/#crispr and https://portals.broadinstitute.org/gpp/public/pool/index\n"
    // A Species column only when both were searched; with one it says the
    // same thing on every row.
    const both = _validateState.activeSpecies === "both"
    out += "sgRNA Sequence\t" + (both ? "Species\t" : "") + "Library\tGene Symbol\tGene ID\tScores\n"
    for (const row of results.found) {
        out += `${_spreadsheetSafe(row.sgRNA)}\t${both ? row.species + "\t" : ""}${_spreadsheetSafe(row.library)}\t${_spreadsheetSafe(row.symbol)}\t${_spreadsheetSafe(row.geneId)}\t${_spreadsheetSafe(row.scores)}\n`
    }
    return out
}

function VAL_createNotFoundOutput(results) {
    var out = "sgRNA Sequence\n"
    for (const seq of results.notFound) {
        out += _spreadsheetSafe(seq) + "\n"
    }
    return out
}

// -----------------------------------------------------------------------------
// Sequences that no library holds: ask for the gene and genome they were
// expected in, then look for them there the way Context does.
// -----------------------------------------------------------------------------

function VGS_panel() {
    const list = _validateState.notFoundList || []
    if (!list.length) return ""
    return `<div class="vgsBox"><p class="vgsNote">These sequences are not in any library. Give the gene and ` +
        `genome each one was expected in, and the app looks for it in that gene, with an NGG PAM after it, on either strand.</p>` +
        list.map((seq, i) =>
            `<div class="vgsRow"><code>${_escapeHtml(seq)}</code> ` +
            `<input type="text" id="vgsGene${i}" placeholder="gene, e.g. RAN" spellcheck="false" autocomplete="off"> ` +
            `<select id="vgsSpecies${i}"><option value="human">Human (hg38)</option><option value="mouse">Mouse (mm39)</option></select> ` +
            `<button class="validate-btn" onclick="VGS_search(${i})">Search gene</button>` +
            `<div class="vgsResult" id="vgsResult${i}"></div></div>`).join("") +
        `</div>`
}

async function VGS_search(i) {
    const seq = _validateState.notFoundList[i]
    const gene = document.getElementById(`vgsGene${i}`).value.trim()
    const species = document.getElementById(`vgsSpecies${i}`).value
    const out = document.getElementById(`vgsResult${i}`)
    if (!gene) { out.textContent = "Enter the gene first."; return }
    out.textContent = `Searching ${gene} in ${species === "mouse" ? "mm39" : "hg38"}…`
    try {
        const r = await _gcLocate(species, gene, seq)
        _validateState.vgsSearched[i] = { gene: gene, species: species }
        const found = r.status === "ok" || r.status === "multi"
        out.innerHTML = VGS_resultHtml(r, gene, species) +
            (found ? ` <button class="validate-btn" onclick="VGS_inspect(${i})" title="Open the primer design for this sequence in ${_escapeHtml(gene)}: the flank, the cut site, the Primer-BLAST settings and the primers.">Context</button>` : "")
    } catch (e) {
        out.textContent = e.message
    }
}

// The Context view (primer design) for a sequence no library holds, in the gene
// and genome it was searched in.
function VGS_inspect(i) {
    const seq = _validateState.notFoundList[i]
    const s = _validateState.vgsSearched[i]
    if (!seq || !s) return
    GC_open(s.gene, seq, s.gene, s.species)
}

function VGS_resultHtml(r, gene, species) {
    const asm = species === "mouse" ? "mm39" : "hg38"
    const g = _escapeHtml(gene)
    if (r.status === "noGene") return `${g} was not found in ${asm} at UCSC. Check the symbol, or try the current one.`
    if (r.status === "tooLong") return `${g} spans ${((r.span.end - r.span.start) / 1e6).toFixed(1)} Mb, more than this search covers.`
    if (r.status === "noHit") return `<b>Not found</b> in ${g} (±2 kb, ${asm}) with an NGG PAM on either strand.`
    const at = r.sites.map(s => `${_escapeHtml(s.chrom)}:${(s.spacerStart + 1).toLocaleString()} (${s.strand})`)
    if (r.status === "ok") return `<b>Found</b> in ${g} at ${at[0]}, ${asm}, with an NGG PAM.`
    return `<b>Found ${r.sites.length} times</b> in ${g} (${asm}): ${at.join(", ")}.`
}

