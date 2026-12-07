import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

const DICT_URL = new URL('./rime-ice.dict.br', import.meta.url);
const MAX_CANDIDATES = 40;
const MAX_PINYIN_LEN = 36;
const USER_FILE = 'rime-ice-user.json';

function normalizeInput(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
}

function normalizePinyin(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/ü/g, 'v')
    .replace(/[1-5]/g, '')
    .replace(/\s+/g, "'")
    .replace(/'+/g, "'");
}

function pushCapped(map, key, entry, cap = 60) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(entry);
  if (list.length > cap) {
    list.sort((a, b) => b.score - a.score);
    list.length = cap;
  }
}

/**
 * Local Rime Ice sentence decoder. The compressed dictionary is produced at
 * build time; this module performs no network access at runtime.
 */
export class SmartPinyinIme {
  #ready = null;
  #dataPath;
  #loaded = false;
  #user = new Map();
  #saveTimer = null;
  #fullPy = new Map();
  #initials = new Map();
  #chars = new Map();
  #syllables = new Set();
  #syllablePrefixes = new Set();
  #maxWordLetters = 1;
  #userReady = null;

  constructor(options = {}) {
    this.#dataPath = typeof options.dataPath === 'string' ? options.dataPath : '';
    this.#userReady = this.#loadUser();
  }

  async ready() {
    await this.#userReady;
    if (!this.#ready) this.#ready = this.#loadDictionary();
    return this.#ready;
  }

  async #loadUser() {
    if (!this.#dataPath) return;
    try {
      const raw = JSON.parse(await readFile(join(this.#dataPath, USER_FILE), 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [word, count] of Object.entries(raw)) {
          if (typeof count === 'number' && count > 0) this.#user.set(word, count);
        }
      }
    } catch {
      /* first run or unreadable cache */
    }
  }

  async #loadDictionary() {
    const compressed = await readFile(DICT_URL);
    const text = brotliDecompressSync(compressed).toString('utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      const [word, pyRaw, scoreRaw] = line.split('\t');
      if (!word || !pyRaw) continue;
      const py = normalizePinyin(pyRaw);
      const segs = py.split("'").filter(Boolean);
      const letterLen = py.replace(/'/g, '').length;
      if (letterLen === 0) continue;
      const score = Number(scoreRaw) || 0;
      const entry = { word, py, segs, letterLen, score };
      if (word.length === 1 && segs.length === 1) {
        pushCapped(this.#chars, segs[0], { word, score }, 80);
      } else if (word.length >= 2 && word.length <= 12) {
        const flat = py.replace(/'/g, '');
        pushCapped(this.#fullPy, flat, entry, 60);
        pushCapped(this.#initials, segs.map((seg) => seg[0]).join(''), entry, 60);
      }
      for (const seg of segs) {
        this.#syllables.add(seg);
        for (let i = 1; i <= seg.length; i++) this.#syllablePrefixes.add(seg.slice(0, i));
      }
      this.#maxWordLetters = Math.max(this.#maxWordLetters, letterLen);
    }
    for (const list of this.#fullPy.values()) list.sort((a, b) => b.score - a.score);
    for (const list of this.#initials.values()) list.sort((a, b) => b.score - a.score);
    for (const list of this.#chars.values()) list.sort((a, b) => b.score - a.score);
    this.#loaded = true;
  }

  #userScore(word) {
    return Math.min(1200, (this.#user.get(word) || 0) * 30);
  }

  async query(rawInput) {
    await this.ready();
    const clean = normalizeInput(rawInput);
    if (!clean) return { displayPinyin: '', candidates: [] };
    const candidates = [];
    const seen = new Set();
    const add = (text, consume, score, py, priority = 0) => {
      if (!text || seen.has(text)) return;
      seen.add(text);
      candidates.push({
        text,
        consume: Math.max(1, Math.min(clean.length, consume)),
        score: score + this.#userScore(text),
        py,
        priority,
      });
    };

    const exact = this.#fullPy.get(clean) || [];
    for (const entry of exact) add(entry.word, clean.length, entry.score, entry.py, 3);
    const initials = this.#initials.get(clean) || [];
    for (const entry of initials) add(entry.word, clean.length, entry.score, entry.py, 2);

    const best = this.#viterbi(clean);
    if (best) add(best.text, clean.length, best.score, best.py, 0);

    // A partial sentence still offers high-confidence leading words.
    if (clean.length >= 2) {
      for (let len = 1; len < clean.length; len++) {
        const entries = this.#fullPy.get(clean.slice(0, len));
        if (!entries) continue;
        for (const entry of entries) add(entry.word, entry.letterLen, entry.score, entry.py, 1);
      }
    }

    // First-syllable character candidates, useful before a word is complete.
    const firstSyllable = this.#firstSyllable(clean);
    if (firstSyllable) {
      const chars = this.#chars.get(firstSyllable.syllable) || [];
      for (const entry of chars.slice(0, 30)) add(entry.word, firstSyllable.length, entry.score - 500, firstSyllable.syllable);
    }

    if (candidates.length === 0) {
      const fallback = this.#viterbi(clean);
      if (fallback) add(fallback.text, clean.length, fallback.score, fallback.py);
    }

    candidates.sort((a, b) => b.priority - a.priority || b.score - a.score || a.text.localeCompare(b.text));
    return {
      displayPinyin: best?.py || firstSyllable?.syllable || clean,
      candidates: candidates.slice(0, MAX_CANDIDATES).map(({ text, consume }) => ({ text, consume })),
    };
  }

  #firstSyllable(clean) {
    for (let len = Math.min(6, clean.length); len >= 1; len--) {
      const syllable = clean.slice(0, len);
      if (this.#syllables.has(syllable) || this.#syllablePrefixes.has(syllable)) {
        return { syllable: this.#syllables.has(syllable) ? syllable : '', length: len };
      }
    }
    return null;
  }

  #edgesAt(clean, pos) {
    const edges = [];
    const maxLen = Math.min(MAX_PINYIN_LEN, clean.length - pos);
    for (let len = 1; len <= maxLen; len++) {
      const key = clean.slice(pos, pos + len);
      const words = this.#fullPy.get(key);
      if (words) {
        for (const entry of words) {
          edges.push({ end: pos + len, text: entry.word, py: entry.py, score: entry.score - 500 });
        }
      }
      const initials = this.#initials.get(key);
      if (initials) {
        for (const entry of initials) {
          if (len <= 8) edges.push({ end: pos + len, text: entry.word, py: entry.py, score: entry.score - 2800 });
        }
      }
    }
    for (let len = 1; len <= Math.min(6, clean.length - pos); len++) {
      const syllable = clean.slice(pos, pos + len);
      const chars = this.#chars.get(syllable);
      if (!chars) continue;
      for (const entry of chars) {
        edges.push({ end: pos + len, text: entry.word, py: syllable, score: entry.score - 1100 });
      }
    }
    if (edges.length === 0) {
      edges.push({ end: pos + 1, text: clean[pos], py: clean[pos], score: -12000 });
    }
    return edges;
  }

  #viterbi(clean) {
    const n = clean.length;
    const best = new Array(n + 1).fill(-Infinity);
    const prev = new Array(n + 1).fill(null);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      for (const edge of this.#edgesAt(clean, i)) {
        const next = best[i] + edge.score;
        if (next > best[edge.end]) {
          best[edge.end] = next;
          prev[edge.end] = { from: i, edge };
        }
      }
    }
    if (!Number.isFinite(best[n])) return null;
    const parts = [];
    let at = n;
    while (at > 0) {
      const step = prev[at];
      if (!step) return null;
      parts.push(step.edge.text);
      at = step.from;
    }
    parts.reverse();
    return {
      text: parts.join(''),
      py: parts.join("'"),
      score: best[n],
    };
  }

  recordPick(text) {
    const word = String(text ?? '').trim();
    if (!word) return;
    this.#user.set(word, (this.#user.get(word) || 0) + 1);
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      void this.#persist();
    }, 400);
    this.#saveTimer.unref?.();
  }

  async #persist() {
    if (!this.#dataPath) return;
    try {
      const data = Object.fromEntries(this.#user.entries());
      await writeFile(join(this.#dataPath, USER_FILE), JSON.stringify(data), 'utf8');
    } catch {
      /* best-effort learning cache */
    }
  }

  get loaded() {
    return this.#loaded;
  }
}
