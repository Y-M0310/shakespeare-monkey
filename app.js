'use strict';

const CHARS_PER_SECOND = 60;
const ROWS_TO_SHOW = 24;
const MAX_RETAINED_CHARS = 30000;
const TRIM_CHARS = 15000;

const CORPUS_SOURCES = [
  {
    label: 'Project Gutenberg',
    url: 'https://www.gutenberg.org/files/100/100-0.txt',
  },
  {
    label: 'ミラー',
    url: 'https://raw.githubusercontent.com/grafana/loki/main/pkg/logql/sketch/testdata/shakspeare.txt',
  },
];

const FALLBACK_TEXT = `
To be, or not to be, that is the question.
Whether 'tis nobler in the mind to suffer the slings and arrows of outrageous fortune.
All the world's a stage, and all the men and women merely players.
Friends, Romans, countrymen, lend me your ears; I come to bury Caesar, not to praise him.
Et tu, Brute? Then fall, Caesar.
Cowards die many times before their deaths; the valiant never taste of death but once.
Now is the winter of our discontent.
A horse, a horse, my kingdom for a horse!
Once more unto the breach, dear friends, once more.
We few, we happy few, we band of brothers.
If music be the food of love, play on.
Some are born great, some achieve greatness, and some have greatness thrust upon them.
Love all, trust a few, do wrong to none.
The course of true love never did run smooth.
Lord, what fools these mortals be!
Though she be but little, she is fierce.
What's in a name? That which we call a rose by any other name would smell as sweet.
But soft, what light through yonder window breaks? It is the east, and Juliet is the sun.
Parting is such sweet sorrow.
Double, double toil and trouble; fire burn and cauldron bubble.
Fair is foul, and foul is fair.
Out, damned spot! Out, I say!
Tomorrow, and tomorrow, and tomorrow, creeps in this petty pace from day to day.
Life's but a walking shadow, a poor player that struts and frets his hour upon the stage.
It is a tale told by an idiot, full of sound and fury, signifying nothing.
Brevity is the soul of wit.
Though this be madness, yet there is method in't.
The lady doth protest too much, methinks.
Good night, sweet prince, and flights of angels sing thee to thy rest.
Shall I compare thee to a summer's day? Thou art more lovely and more temperate.
Love looks not with the eyes, but with the mind.
The fool doth think he is wise, but the wise man knows himself to be a fool.
Better three hours too soon than a minute too late.
Uneasy lies the head that wears a crown.
We are such stuff as dreams are made on, and our little life is rounded with a sleep.
All that glisters is not gold.
The quality of mercy is not strained.
If you prick us, do we not bleed? If you tickle us, do we not laugh?
Cry havoc, and let slip the dogs of war.
Beware the ides of March.
The fault, dear Brutus, is not in our stars, but in ourselves.
Men at some time are masters of their fates.
This above all: to thine own self be true.
Neither a borrower nor a lender be.
Give every man thy ear, but few thy voice.
`;

function stripGutenbergBoilerplate(text) {
  const startMarker = text.search(/\*\*\* START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*/i);
  let body = text;
  if (startMarker >= 0) {
    const lineEnd = text.indexOf('\n', startMarker);
    body = lineEnd >= 0 ? text.slice(lineEnd + 1) : text.slice(startMarker);
  }
  const endMarker = body.search(/\*\*\* END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK/i);
  if (endMarker >= 0) body = body.slice(0, endMarker);
  return body;
}

function normalizeCorpus(text) {
  const chars = [];
  const originalMap = [];

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let normalized = null;
    if (code >= 97 && code <= 122) normalized = text[i];
    else if (code >= 65 && code <= 90) normalized = String.fromCharCode(code + 32);
    else normalized = ' ';

    if (normalized === ' ' && (chars.length === 0 || chars[chars.length - 1] === ' ')) {
      continue;
    }
    chars.push(normalized);
    originalMap.push(i);
  }

  while (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    originalMap.pop();
  }

  return {
    normalized: chars.join(''),
    originalMap: Int32Array.from(originalMap),
  };
}

function charValue(char) {
  if (char === ' ') return 0;
  const code = char.charCodeAt(0);
  if (code >= 97 && code <= 122) return code - 96;
  return -1;
}

function encodeGram(text, start, length) {
  let code = 0;
  for (let i = 0; i < length; i += 1) {
    const value = charValue(text[start + i]);
    if (value < 0) return -1;
    code = code * 27 + value;
  }
  return code;
}

function buildIndex(normalized, length) {
  const map = new Map();
  let noSpaceDistinct = 0;
  const highestPower = 27 ** (length - 1);
  let rollingCode = encodeGram(normalized, 0, length);

  for (let start = 0; start + length <= normalized.length; start += 1) {
    if (start > 0) {
      const outgoing = charValue(normalized[start - 1]);
      const incoming = charValue(normalized[start + length - 1]);
      rollingCode = (rollingCode - outgoing * highestPower) * 27 + incoming;
    }

    if (!map.has(rollingCode)) {
      map.set(rollingCode, start);
      if (!normalized.slice(start, start + length).includes(' ')) {
        noSpaceDistinct += 1;
      }
    }
  }

  return {
    map,
    length,
    distinct: map.size,
    noSpaceDistinct,
  };
}

function extendMatch(stream, corpus, streamStart, corpusStart, length) {
  let start = streamStart;
  let matchedCorpusStart = corpusStart;
  let end = streamStart + length;

  while (
    start > 0 &&
    matchedCorpusStart > 0 &&
    stream[start - 1] === corpus[matchedCorpusStart - 1]
  ) {
    start -= 1;
    matchedCorpusStart -= 1;
  }

  while (
    end < stream.length &&
    matchedCorpusStart + (end - start) < corpus.length &&
    stream[end] === corpus[matchedCorpusStart + (end - start)]
  ) {
    end += 1;
  }

  return {
    start,
    end,
    length: end - start,
    corpusStart: matchedCorpusStart,
    fragment: stream.slice(start, end),
  };
}

function containsMatch(outer, inner) {
  return outer.start <= inner.start && outer.end >= inner.end;
}

function removeContainedMatches(matches) {
  const sorted = [...matches].sort((a, b) => b.length - a.length || a.start - b.start);
  const kept = [];
  for (const match of sorted) {
    if (!kept.some((other) => containsMatch(other, match))) kept.push(match);
  }
  return kept.sort((a, b) => a.start - b.start || b.length - a.length);
}

function findMatches(stream, corpus, index, firstStart, lastStart) {
  const found = [];
  const length = index.length;
  const from = Math.max(0, firstStart);
  const to = Math.min(lastStart, stream.length - length);

  for (let start = from; start <= to; start += 1) {
    const code = encodeGram(stream, start, length);
    if (code < 0) continue;
    const corpusStart = index.map.get(code);
    if (corpusStart === undefined) continue;
    if (stream.slice(start, start + length) !== corpus.slice(corpusStart, corpusStart + length)) {
      continue;
    }
    found.push(extendMatch(stream, corpus, start, corpusStart, length));
  }

  return removeContainedMatches(found);
}

function mergeMatches(existing, candidates) {
  const added = [];

  for (const candidate of removeContainedMatches(candidates)) {
    if (existing.some((match) => containsMatch(match, candidate))) continue;
    added.push(candidate);
  }

  const keptExisting = existing.filter(
    (match) => !added.some((candidate) => containsMatch(candidate, match)),
  );

  return {
    matches: [...keptExisting, ...added].sort((a, b) => a.start - b.start),
    added,
  };
}

function contextForMatch(originalText, originalMap, match, radius = 85) {
  if (!originalText || !originalMap || match.corpusStart === undefined) return '';
  const originalStart = originalMap[match.corpusStart];
  const originalEnd = originalMap[match.corpusStart + match.length - 1] + 1;
  const from = Math.max(0, originalStart - radius);
  const to = Math.min(originalText.length, originalEnd + radius);
  const excerpt = originalText.slice(from, to).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${excerpt}${to < originalText.length ? '…' : ''}`;
}

function randomString(length, charset) {
  const alphabet = charset === 'letters'
    ? 'abcdefghijklmnopqrstuvwxyz'
    : 'abcdefghijklmnopqrstuvwxyz ';
  const values = new Uint32Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(values);
  } else {
    for (let i = 0; i < length; i += 1) values[i] = Math.floor(Math.random() * 0xffffffff);
  }

  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += alphabet[values[i] % alphabet.length];
  }
  return result;
}

function escapeHtml(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function displayFragment(fragment) {
  return fragment.replaceAll(' ', '␣');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    stripGutenbergBoilerplate,
    normalizeCorpus,
    encodeGram,
    buildIndex,
    findMatches,
    mergeMatches,
    contextForMatch,
    randomString,
  };
}

if (typeof document !== 'undefined') {
  const elements = {
    status: document.querySelector('#corpusStatus'),
    pauseButton: document.querySelector('#pauseButton'),
    resetButton: document.querySelector('#resetButton'),
    minLength: document.querySelector('#minLength'),
    charset: document.querySelector('#charset'),
    generatedCount: document.querySelector('#generatedCount'),
    elapsedTime: document.querySelector('#elapsedTime'),
    matchCount: document.querySelector('#matchCount'),
    longestLength: document.querySelector('#longestLength'),
    stream: document.querySelector('#stream'),
    longestFragment: document.querySelector('#longestFragment'),
    longestContext: document.querySelector('#longestContext'),
    foundList: document.querySelector('#foundList'),
    expectedRate: document.querySelector('#expectedRate'),
  };

  const state = {
    stream: '',
    totalGenerated: 0,
    matches: [],
    matchCount: 0,
    longest: null,
    foundKeys: new Set(),
    corpus: null,
    index: null,
    corpusReady: false,
    minLength: Number(elements.minLength.value),
    charset: elements.charset.value,
    paused: false,
    accumulatedMs: 0,
    startedAt: performance.now(),
  };

  function formatElapsed(milliseconds) {
    const totalSeconds = Math.floor(milliseconds / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function activeElapsedMs(now = performance.now()) {
    return state.accumulatedMs + (state.paused ? 0 : now - state.startedAt);
  }

  function updateExpectedRate() {
    if (!state.index) return;
    const alphabetSize = state.charset === 'letters' ? 26 : 27;
    const distinct = state.charset === 'letters'
      ? state.index.noSpaceDistinct
      : state.index.distinct;
    const expectedPerMinute = (distinct / alphabetSize ** state.minLength) * CHARS_PER_SECOND * 60;

    if (expectedPerMinute >= 0.1) {
      const formatted = expectedPerMinute >= 10
        ? Math.round(expectedPerMinute).toLocaleString('ja-JP')
        : expectedPerMinute.toFixed(1);
      elements.expectedRate.textContent =
        `現在の設定では、${state.minLength}文字の断片の開始位置が一致する頻度は、理論上1分あたり約${formatted}回です。`;
    } else {
      const minutesPerMatch = Math.round(1 / expectedPerMinute);
      elements.expectedRate.textContent =
        `現在の設定では、${state.minLength}文字の断片が一致するのは、理論上およそ${minutesPerMatch.toLocaleString('ja-JP')}分に1回です。`;
    }
  }

  function addFoundItem(match) {
    const key = `${match.fragment}:${match.corpusStart}`;
    if (state.foundKeys.has(key)) return;
    state.foundKeys.add(key);

    const empty = elements.foundList.querySelector('.empty');
    if (empty) empty.remove();

    const item = document.createElement('li');
    const fragment = document.createElement('span');
    fragment.className = 'found-fragment';
    fragment.textContent = displayFragment(match.fragment);

    const meta = document.createElement('span');
    meta.className = 'found-meta';
    const context = state.corpus
      ? contextForMatch(state.corpus.original, state.corpus.originalMap, match, 55)
      : '';
    meta.textContent = `${match.length}文字一致${context ? `　${context}` : ''}`;

    item.append(fragment, meta);
    elements.foundList.prepend(item);
    while (elements.foundList.children.length > 8) {
      elements.foundList.lastElementChild.remove();
    }
  }

  function registerAddedMatches(added) {
    if (added.length === 0) return;
    state.matchCount += added.length;

    const notableThreshold = Math.max(7, state.minLength + 2);
    for (const match of added) {
      const isNewLongest = !state.longest || match.length > state.longest.length;
      if (isNewLongest) {
        state.longest = match;
        elements.longestFragment.textContent = displayFragment(match.fragment);
        elements.longestContext.textContent = state.corpus
          ? contextForMatch(state.corpus.original, state.corpus.originalMap, match)
          : '';
      }
      if (match.length >= notableThreshold || isNewLongest) addFoundItem(match);
    }
  }

  function scanRange(firstStart, lastStart) {
    if (!state.corpusReady || !state.index || !state.corpus) return;
    const candidates = findMatches(
      state.stream,
      state.corpus.normalized,
      state.index,
      firstStart,
      lastStart,
    );
    const merged = mergeMatches(state.matches, candidates);
    state.matches = merged.matches;
    registerAddedMatches(merged.added);
  }

  function rescanAll() {
    state.matches = [];
    state.matchCount = 0;
    state.longest = null;
    state.foundKeys.clear();
    elements.foundList.innerHTML = '<li class="empty">7文字以上の断片が見つかると、ここに記録されます。</li>';
    elements.longestFragment.textContent = 'まだ見つかっていません';
    elements.longestContext.textContent = '猿が打ち続けています…';
    scanRange(0, state.stream.length - state.minLength);
  }

  function trimStreamIfNeeded() {
    if (state.stream.length <= MAX_RETAINED_CHARS) return;
    state.stream = state.stream.slice(TRIM_CHARS);
    state.matches = state.matches
      .map((match) => ({
        ...match,
        start: match.start - TRIM_CHARS,
        end: match.end - TRIM_CHARS,
      }))
      .filter((match) => match.end > 0);
  }

  function appendRandomBatch() {
    const oldLength = state.stream.length;
    state.stream += randomString(CHARS_PER_SECOND, state.charset);
    state.totalGenerated += CHARS_PER_SECOND;
    scanRange(oldLength - state.minLength + 1, state.stream.length - state.minLength);
    trimStreamIfNeeded();
  }

  function levelForLength(length) {
    if (length >= 9) return 3;
    if (length >= 7) return 2;
    return 1;
  }

  function renderStream() {
    const wasNearBottom =
      elements.stream.scrollHeight - elements.stream.scrollTop - elements.stream.clientHeight < 90;
    const windowSize = ROWS_TO_SHOW * CHARS_PER_SECOND;
    let windowStart = Math.max(0, state.stream.length - windowSize);
    windowStart = Math.floor(windowStart / CHARS_PER_SECOND) * CHARS_PER_SECOND;
    const visible = state.stream.slice(windowStart);
    const lengths = new Uint16Array(visible.length);

    for (const match of state.matches) {
      const from = Math.max(match.start, windowStart);
      const to = Math.min(match.end, windowStart + visible.length);
      for (let i = from; i < to; i += 1) {
        const offset = i - windowStart;
        if (match.length > lengths[offset]) lengths[offset] = match.length;
      }
    }

    const rows = [];
    for (let rowStart = 0; rowStart < visible.length; rowStart += CHARS_PER_SECOND) {
      const rowEnd = Math.min(rowStart + CHARS_PER_SECOND, visible.length);
      let rowHtml = '';
      let segmentStart = rowStart;
      let segmentLevel = lengths[rowStart] >= state.minLength
        ? levelForLength(lengths[rowStart])
        : 0;

      const flushSegment = (end) => {
        if (end <= segmentStart) return;
        const text = visible.slice(segmentStart, end);
        const html = escapeHtml(text).replaceAll(' ', '<span class="space">·</span>');
        rowHtml += segmentLevel === 0
          ? html
          : `<mark class="level-${segmentLevel}" title="シェイクスピア全集に含まれる断片">${html}</mark>`;
      };

      for (let i = rowStart + 1; i < rowEnd; i += 1) {
        const level = lengths[i] >= state.minLength ? levelForLength(lengths[i]) : 0;
        if (level !== segmentLevel) {
          flushSegment(i);
          segmentStart = i;
          segmentLevel = level;
        }
      }
      flushSegment(rowEnd);
      rows.push(`<div class="row">${rowHtml || '&nbsp;'}</div>`);
    }

    elements.stream.innerHTML = rows.join('');
    if (wasNearBottom || state.totalGenerated <= CHARS_PER_SECOND) {
      elements.stream.scrollTop = elements.stream.scrollHeight;
    }
  }

  function renderStats() {
    elements.generatedCount.textContent = state.totalGenerated.toLocaleString('ja-JP');
    elements.elapsedTime.textContent = formatElapsed(activeElapsedMs());
    elements.matchCount.textContent = state.matchCount.toLocaleString('ja-JP');
    elements.longestLength.textContent = state.longest ? state.longest.length : 0;
  }

  function tick() {
    if (!state.paused) {
      const now = performance.now();
      const elapsed = activeElapsedMs(now);
      const targetGenerated = (Math.floor(elapsed / 1000) + 1) * CHARS_PER_SECOND;
      let toGenerate = targetGenerated - state.totalGenerated;

      if (toGenerate > CHARS_PER_SECOND * 10) {
        const skipped = toGenerate - CHARS_PER_SECOND * 10;
        state.startedAt += (skipped / CHARS_PER_SECOND) * 1000;
        toGenerate = CHARS_PER_SECOND * 10;
      }

      while (toGenerate >= CHARS_PER_SECOND) {
        appendRandomBatch();
        toGenerate -= CHARS_PER_SECOND;
      }
    }
    renderStream();
    renderStats();
  }

  async function fetchCorpusText(source) {
    const cacheName = 'shakespeare-corpus-v1';
    let cache = null;
    try {
      if ('caches' in window) {
        cache = await caches.open(cacheName);
        const cached = await cache.match(source.url);
        if (cached) return { text: await cached.text(), fromCache: true };
      }
    } catch {
      cache = null;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(source.url, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const cacheCopy = cache ? response.clone() : null;

      let text;
      if (response.body && response.body.getReader) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const chunks = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(decoder.decode(value, { stream: true }));
          received += value.byteLength;
          elements.status.textContent =
            `シェイクスピア全集を読み込んでいます… ${(received / 1024 / 1024).toFixed(1)} MB`;
        }
        chunks.push(decoder.decode());
        text = chunks.join('');
      } else {
        text = await response.text();
      }

      if (cache && cacheCopy) {
        try { await cache.put(source.url, cacheCopy); } catch { /* キャッシュ失敗は無視 */ }
      }
      return { text, fromCache: false };
    } finally {
      clearTimeout(timeout);
    }
  }

  function installCorpus(originalText, statusMessage) {
    elements.status.textContent = '全集を照合用に索引化しています…';
    setTimeout(() => {
      const original = stripGutenbergBoilerplate(originalText);
      const normalized = normalizeCorpus(original);
      state.corpus = {
        original,
        normalized: normalized.normalized,
        originalMap: normalized.originalMap,
      };
      state.index = buildIndex(state.corpus.normalized, state.minLength);
      state.corpusReady = true;
      rescanAll();
      updateExpectedRate();
      elements.status.textContent = statusMessage(state.corpus, state.index);
      renderStream();
      renderStats();
    }, 30);
  }

  async function loadCorpus() {
    for (const source of CORPUS_SOURCES) {
      try {
        const { text, fromCache } = await fetchCorpusText(source);
        if (text.length < 1000000 || !/shakespeare/i.test(text.slice(0, 5000))) {
          throw new Error('全集テキストとして認識できませんでした');
        }
        installCorpus(text, (corpus, index) =>
          `全集読み込み完了：約${Math.round(corpus.normalized.length / 10000).toLocaleString('ja-JP')}万文字、${state.minLength}文字断片は${index.distinct.toLocaleString('ja-JP')}種類${fromCache ? '（キャッシュ使用）' : ''}`);
        return;
      } catch {
        elements.status.textContent = `${source.label}から取得できなかったため、別の取得先を試しています…`;
      }
    }

    installCorpus(FALLBACK_TEXT, () =>
      '全集を取得できなかったため、有名な一節の抜粋で照合しています。');
  }

  elements.pauseButton.addEventListener('click', () => {
    if (state.paused) {
      state.paused = false;
      state.startedAt = performance.now();
      elements.pauseButton.textContent = '一時停止';
    } else {
      state.accumulatedMs = activeElapsedMs();
      state.paused = true;
      elements.pauseButton.textContent = '再開';
    }
    renderStats();
  });

  elements.resetButton.addEventListener('click', () => {
    state.stream = '';
    state.totalGenerated = 0;
    state.matches = [];
    state.matchCount = 0;
    state.longest = null;
    state.foundKeys.clear();
    state.paused = false;
    state.accumulatedMs = 0;
    state.startedAt = performance.now();
    elements.pauseButton.textContent = '一時停止';
    elements.foundList.innerHTML = '<li class="empty">7文字以上の断片が見つかると、ここに記録されます。</li>';
    elements.longestFragment.textContent = 'まだ見つかっていません';
    elements.longestContext.textContent = '猿が打ち続けています…';
    tick();
  });

  elements.minLength.addEventListener('change', () => {
    state.minLength = Number(elements.minLength.value);
    if (!state.corpus) return;
    elements.status.textContent = `${state.minLength}文字断片の索引を作り直しています…`;
    state.corpusReady = false;
    setTimeout(() => {
      state.index = buildIndex(state.corpus.normalized, state.minLength);
      state.corpusReady = true;
      rescanAll();
      updateExpectedRate();
      elements.status.textContent =
        `照合中：${state.minLength}文字以上の断片をハイライトします（${state.index.distinct.toLocaleString('ja-JP')}種類を索引化）`;
      renderStream();
      renderStats();
    }, 30);
  });

  elements.charset.addEventListener('change', () => {
    state.charset = elements.charset.value;
    updateExpectedRate();
  });

  tick();
  setInterval(tick, 200);
  loadCorpus();
}
