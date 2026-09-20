/**
 * DOM overlay: clock, coverage legend, attribution. Plain DOM, no framework.
 */
import {resolveLineFilter, type FilterGroup} from './filter.ts';
import {nameIn, type Language} from './language.ts';
import type {Backend} from '../render/api.ts';
import {
  DAY_SEC,
  formatServiceDay,
  formatServiceTime,
  calendarCandidates,
  isQuietHour,
  nextMorning,
} from '../core/time.ts';

export interface ClockState {
  /** Seconds since the 03:00 service-day start. */
  sec: number;
  day: Date;
  /** Simulated seconds per real second; 0 pauses. */
  rate: number;
  live: boolean;
}

const RATES = [1, 10, 60, 600];

/**
 * The disclosure chevron, drawn rather than typed.
 *
 * '▸' at the size this needs to be renders as a few pixels of ink and is
 * effectively invisible. A stroked path stays legible, and rotating it is a
 * clearer state change than swapping one glyph for another.
 */
const TWISTY =
  '<span class="twisty" aria-hidden="true">' +
  '<svg viewBox="0 0 16 16" width="16" height="16">' +
  '<path d="M6 3.5 L11 8 L6 12.5" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg></span>';

export interface LegendEntry {
  /** Romanised name. Falls back to the Japanese one where none is published. */
  label: string;
  labelJa: string;
  /** Japanese operator name. Also the grouping key, so it must not change. */
  operator: string;
  operatorEn: string;
  /** Line-style index the renderer uses, so hovering can highlight this line. */
  styleIndex: number;
  color: [number, number, number];
  /** True when the timetable is published rather than fabricated. */
  published: boolean;
  /** False when we could not recover a running order: track drawn, no trains. */
  hasService: boolean;
}

function linearToCss([r, g, b]: [number, number, number]): string {
  const enc = (c: number) =>
    Math.round(
      255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055),
    );
  return `rgb(${enc(r)}, ${enc(g)}, ${enc(b)})`;
}

export class AppUi {
  private readonly timeEl: HTMLElement;
  private readonly dayEl: HTMLElement;
  private readonly countEl: HTMLElement;
  private readonly rateButtons: HTMLButtonElement[] = [];
  private readonly scrubber: HTMLInputElement;
  private readonly playButton: HTMLButtonElement;
  private readonly dateInput: HTMLInputElement;

  constructor(
    root: HTMLElement,
    private readonly state: ClockState,
    private readonly onChange: () => void,
  ) {
    root.innerHTML = `
      <div class="panel clock">
        <div class="row">
          <button class="play"></button>
          <div class="readout">
            <div class="time"></div>
            <div class="day"></div>
          </div>
          <button class="skip" title="Jump to 06:00, when service is properly under way">&raquo;</button>
          <button class="now">now</button>
        </div>
        <input class="date" type="date" />
        <input class="scrub" type="range" min="0" max="${DAY_SEC - 1}" step="1" />
        <div class="row rates"></div>
        <div class="count"></div>
      </div>
      <div class="panel places">
        <select class="complexes" aria-label="Fly to a station complex"></select>
        <button class="focus-network">Whole network</button>
        <button class="about" title="What this map gets wrong">?</button>
      </div>
      <details class="panel legend">
        <summary class="legend-head">
          ${TWISTY}<span>Lines</span><span class="legend-count"></span>
        </summary>
        <div class="entries"></div>
      </details>
      <div class="attribution"></div>
    `;

    this.timeEl = root.querySelector('.time')!;
    this.dayEl = root.querySelector('.day')!;
    this.countEl = root.querySelector('.count')!;
    this.scrubber = root.querySelector('.scrub')!;
    this.playButton = root.querySelector('.play')!;
    this.dateInput = root.querySelector('.date')!;

    this.dateInput.addEventListener('change', () => {
      const [y, m, d] = this.dateInput.value.split('-').map(Number);
      if (!y || !m || !d) return;
      // Construct in local time: the service day is a calendar day in Japan, and
      // `new Date('2026-08-09')` would parse as UTC and land on the day before.
      this.state.day = new Date(y, m - 1, d);
      this.state.live = false;
      this.sync();
      this.onChange();
    });

    this.playButton.addEventListener('click', () => {
      this.state.rate = this.state.rate === 0 ? 60 : 0;
      this.state.live = false;
      this.sync();
      this.onChange();
    });

    root.querySelector('.skip')!.addEventListener('click', () => {
      const next = nextMorning(this.state.sec);
      this.state.sec = next.sec;
      if (next.advanceDay) {
        this.state.day = new Date(this.state.day.getTime() + DAY_SEC * 1000);
      }
      this.state.live = false;
      this.sync();
      this.onChange();
    });

    root.querySelector('.now')!.addEventListener('click', () => {
      this.state.live = true;
      this.state.rate = 1;
      this.onChange();
      this.sync();
    });

    this.scrubber.addEventListener('input', () => {
      this.state.sec = Number(this.scrubber.value);
      this.state.live = false;
      this.sync();
    });

    // Open on a wide screen, closed on a phone: 147 lines is a third of a
    // small viewport, and the map is the point.
    const legend = root.querySelector<HTMLDetailsElement>('.legend');
    if (legend) legend.open = window.innerWidth >= 900;

    const rates = root.querySelector('.rates')!;
    for (const rate of RATES) {
      const b = document.createElement('button');
      b.textContent = `×${rate}`;
      b.addEventListener('click', () => {
        this.state.rate = rate;
        this.state.live = false;
        this.sync();
      });
      rates.appendChild(b);
      this.rateButtons.push(b);
    }
  }

  /**
   * Japanese or romanised place names, for the whole interface at once.
   *
   * Both are the real name of the place — 新宿 is what the signs say, Shinjuku is
   * what a visitor can pronounce and search for — so this is a toggle rather than
   * a setting with a correct answer.
   *
   * It has to drive the legend and the map together. Half-translating was worse
   * than either language alone: the legend said 大江戸線 while the map said
   * Tochomae, so the same line read as two unrelated things depending on where
   * you looked.
   */
  setLanguageToggle(
    initial: Language,
    onChange: (language: Language) => void,
  ): void {
    const host = document.querySelector('.places');
    if (!host) return;

    const label = document.createElement('label');
    label.className = 'lang';
    label.title = 'Show station, line and operator names in Japanese';

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = initial === 'ja';

    // Always in Japanese, both states. A romaji reader recognises 日本語 as the
    // thing they are turning on, and a Japanese reader should not have to look
    // for the word "Japanese" written in English.
    const text = document.createElement('span');
    text.textContent = '日本語';

    box.addEventListener('change', () => {
      onChange(box.checked ? 'ja' : 'en');
    });

    label.append(box, text);
    host.appendChild(label);
  }

  /**
   * Which graphics API is actually driving the canvas.
   *
   * Worth a permanent corner of the screen rather than a console line: the two
   * backends draw the same scene by different means, so "is this the WebGPU
   * path?" is the first question any report about how this looks or performs
   * has to answer, and the person looking is rarely the person who can open a
   * console. Where WebGL2 won by default the tooltip carries the reason, which
   * otherwise survives only in a console warning nobody read.
   */
  setBackend(backend: Backend, reason?: string): void {
    const host = document.querySelector('.clock');
    if (!host) return;

    const tag = document.createElement('span');
    tag.className = `backend ${backend}`;
    tag.textContent = backend === 'webgpu' ? 'WebGPU' : 'WebGL2';
    tag.title = reason
      ? `Rendering with WebGL2 — WebGPU was unavailable: ${reason}`
      : `Rendering with ${tag.textContent}`;
    host.appendChild(tag);
  }

  /** Wire the two framing shortcuts. Search and a full selector arrive in M5. */
  /**
   * One button per modelled complex, named in the current language.
   *
   * Built from the loaded assets rather than hard-coded, so adding a complex is
   * a data change: author it in complexes.json, build it, list it in main.ts.
   */
  setComplexButtons(
    titles: Array<{ja: string; en: string}>,
    onFocus: (index: number) => void,
  ): void {
    const host =
      document.querySelector<HTMLSelectElement>('.places .complexes');
    if (!host) return;
    host.innerHTML = '';

    // A list, not a row of buttons. Three fitted; five do not, and the number
    // only goes up. The first entry is a label rather than a destination, so
    // the control reads as a prompt when nothing has been chosen.
    const prompt = document.createElement('option');
    prompt.value = '';
    this.named.push({el: prompt, ja: '駅を選ぶ', en: 'Fly to a station…'});
    prompt.textContent = nameIn(this.language, '駅を選ぶ', 'Fly to a station…');
    host.appendChild(prompt);

    titles.forEach((title, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.className = 'focus-complex';
      this.named.push({el: option, ja: title.ja, en: title.en});
      option.textContent = nameIn(this.language, title.ja, title.en);
      host.appendChild(option);
    });

    host.addEventListener('change', () => {
      if (host.value === '') return;
      onFocus(Number(host.value));
    });
  }

  onFocus(network: () => void): void {
    document
      .querySelector('.focus-network')
      ?.addEventListener('click', network);
  }

  /** Elements showing a place name, with both spellings of it. */
  private named: Array<{el: HTMLElement; ja: string; en: string}> = [];
  private language: Language = 'en';

  /** Rewrite every name in the legend. Call on a language change. */
  setLanguage(language: Language): void {
    this.language = language;
    for (const {el, ja, en} of this.named) {
      el.textContent = nameIn(language, ja, en);
    }
  }

  private syntheticNote =
    'Dimmed lines have no published timetable in this dataset.';

  /**
   * Say plainly how much of what is moving is invented. The viewer looks
   * authoritative, so fabricated service must never pass for measured.
   */
  setSyntheticNote(count: number): void {
    this.syntheticNote =
      count > 0
        ? 'Only Toei publishes timetables without an API key, so the other ' +
          `${count} lines shown run FABRICATED schedules — a plausible regular ` +
          'service, not real times. They are drawn lighter and thinner.'
        : 'All lines shown run published timetables.';
  }

  /**
   * Lines grouped by operator in collapsible sections.
   *
   * 147 lines is far too many for a flat list, and they cluster naturally by
   * company. Operators with published timetables open by default; the rest start
   * collapsed so the panel stays a summary until asked otherwise.
   */
  setLegend(
    entries: LegendEntry[],
    attribution: string[],
    onHighlight?: (styles: number[]) => void,
    onFilter?: (visible: Set<number> | null) => void,
    onFrame?: (styles: number[]) => void,
  ): void {
    const host = document.querySelector('.legend .entries');
    if (!host) return;
    host.innerHTML = '';

    // Hover to locate. With 147 lines the legend is otherwise a list of names
    // with no way to find the thing it names on the map.
    const highlight = (styles: number[]) => onHighlight?.(styles);
    host.addEventListener('pointerleave', () => highlight([]));

    const byOperator = new Map<string, LegendEntry[]>();
    for (const e of entries) {
      const list = byOperator.get(e.operator);
      if (list) list.push(e);
      else byOperator.set(e.operator, [e]);
    }

    const groups = [...byOperator].sort((a, b) => {
      const aPublished = a[1].some(e => e.published);
      const bPublished = b[1].some(e => e.published);
      if (aPublished !== bPublished) return aPublished ? -1 : 1;
      return b[1].length - a[1].length;
    });

    // --- Filtering ---------------------------------------------------------
    //
    // Two levels of checkbox with one rule between them: an unticked panel means
    // "no opinion", so nothing ticked anywhere shows everything, and ticking a
    // company shows all of it until you tick specific lines within it. That way
    // the common case (show me one company) is one click, and narrowing further
    // never requires first unticking what you already said.
    const checkedCompanies = new Set<string>();
    const checkedLines = new Set<number>();
    const filterGroups: FilterGroup[] = groups.map(([operator, lines]) => ({
      operator,
      styles: lines.map(l => l.styleIndex),
    }));

    const resolveFilter = () =>
      resolveLineFilter(filterGroups, checkedCompanies, checkedLines);

    const rows: Array<{styleIndex: number; row: HTMLElement}> = [];
    const companyRows: Array<{operator: string; row: HTMLElement}> = [];
    // Switching language rewrites these in place. Rebuilding the panel would be
    // simpler and would throw away every open disclosure and every tick.
    //
    // Only the legend's own entries are dropped: the complex buttons register
    // here too, and clearing the lot would silently stop translating them the
    // next time the legend is rebuilt.
    this.named = this.named.filter(entry => !host.contains(entry.el));
    const noteHost = document.createElement('div');
    noteHost.className = 'filter-note';
    noteHost.style.display = 'none';

    const applyFilter = () => {
      const visible = resolveFilter();
      for (const {styleIndex, row} of rows) {
        row.classList.toggle(
          'filtered',
          visible !== null && !visible.has(styleIndex),
        );
      }
      for (const {operator, row} of companyRows) {
        const lines = byOperator.get(operator) ?? [];
        const anyVisible =
          visible === null || lines.some(l => visible.has(l.styleIndex));
        row.classList.toggle('filtered', !anyVisible);
      }
      const shown = visible === null ? entries.length : visible.size;
      noteHost.style.display = visible === null ? 'none' : '';
      const label = noteHost.querySelector('span');
      if (label) label.textContent = `showing ${shown} of ${entries.length}`;
      onFilter?.(visible);
    };

    for (const [operator, lines] of groups) {
      const published = lines.some(e => e.published);

      const details = document.createElement('details');
      details.className = 'op' + (published ? ' published' : '');
      details.open = published;

      const groupStyles = lines.map(l => l.styleIndex);
      details.addEventListener('pointerenter', () => highlight(groupStyles));

      const summary = document.createElement('summary');
      summary.innerHTML =
        TWISTY + '<span class="op-name"></span><span class="op-count"></span>';

      /*
       * The twisty is the only thing that expands the company. Clicking the
       * name flies the camera to its lines.
       *
       * Framing on expand — the first attempt — conflated two intentions, so
       * tidying the panel away took the camera on a trip. `<details>` toggles
       * on any click anywhere in its summary, so everything except the twisty
       * has to have that default suppressed.
       *
       * Keyboard activation is let through untouched. A click from Enter or
       * Space reports `detail === 0`, and a disclosure that could not be opened
       * from the keyboard would be worse than the problem being fixed.
       */
      summary.addEventListener('click', event => {
        const target = event.target as HTMLElement | null;
        if (event.detail === 0) return;
        if (target?.closest('.twisty')) return;
        event.preventDefault();
        onFrame?.(groupStyles);
      });
      const opName = summary.querySelector<HTMLElement>('.op-name')!;
      const anyOf = lines[0];
      this.named.push({
        el: opName,
        ja: operator,
        en: anyOf?.operatorEn || operator,
      });
      opName.textContent = nameIn(this.language, operator, anyOf?.operatorEn);
      summary.querySelector('.op-count')!.textContent = String(lines.length);

      const companyBox = document.createElement('input');
      companyBox.type = 'checkbox';
      companyBox.title = `Show ${operator || 'this company'}`;
      // Without this the click reaches the summary and toggles the disclosure,
      // so ticking a company would also collapse the lines you are about to tick.
      companyBox.addEventListener('click', e => e.stopPropagation());
      companyBox.addEventListener('change', () => {
        if (companyBox.checked) checkedCompanies.add(operator);
        else checkedCompanies.delete(operator);
        applyFilter();
      });
      // After the twisty, so the disclosure stays the outermost control — the
      // convention everywhere else, and the reason it reads as a tree.
      summary.querySelector('.twisty')!.after(companyBox);
      companyRows.push({operator, row: summary});
      details.appendChild(summary);

      for (const line of lines) {
        const row = document.createElement('div');
        row.className = 'entry' + (line.published ? '' : ' muted');
        row.innerHTML =
          `<span class="swatch" style="background:${linearToCss(line.color)}"></span>` +
          '<span class="label"></span><span class="tag"></span>';
        const labelEl = row.querySelector<HTMLElement>('.label')!;
        this.named.push({el: labelEl, ja: line.labelJa, en: line.label});
        labelEl.textContent = nameIn(this.language, line.labelJa, line.label);

        const lineBox = document.createElement('input');
        lineBox.type = 'checkbox';
        lineBox.title = `Show ${line.label}`;
        lineBox.addEventListener('click', e => e.stopPropagation());
        lineBox.addEventListener('change', () => {
          if (lineBox.checked) checkedLines.add(line.styleIndex);
          else checkedLines.delete(line.styleIndex);
          applyFilter();
        });
        row.prepend(lineBox);
        rows.push({styleIndex: line.styleIndex, row});
        // Stop propagation so a line's own hover wins over its company's.
        row.addEventListener('pointerenter', e => {
          e.stopPropagation();
          highlight([line.styleIndex]);
        });
        row.addEventListener('pointerleave', () => highlight(groupStyles));
        // Clicking a line flies to it. The checkbox has its own handler and
        // stops there, so ticking one never moves the camera.
        row.addEventListener('click', () => onFrame?.([line.styleIndex]));
        const tag = row.querySelector('.tag')!;
        if (!line.hasService) {
          tag.textContent = 'track only';
          row.title =
            'The running order could not be recovered from the source geometry, ' +
            'so the track is drawn but no trains run on it.';
        } else if (!line.published) {
          tag.textContent = 'invented';
          row.title =
            'Fabricated schedule — a plausible service, not real times.';
        }
        details.appendChild(row);
      }
      host.appendChild(details);
    }

    noteHost.innerHTML = '<span></span>';
    const clear = document.createElement('button');
    clear.textContent = 'show all';
    clear.addEventListener('click', () => {
      checkedCompanies.clear();
      checkedLines.clear();
      for (const box of host.querySelectorAll<HTMLInputElement>(
        'input[type=checkbox]',
      )) {
        box.checked = false;
      }
      applyFilter();
    });
    noteHost.appendChild(clear);
    host.appendChild(noteHost);

    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = this.syntheticNote;
    host.appendChild(note);

    const count = document.querySelector('.legend-count');
    if (count) count.textContent = String(entries.length);

    const attr = document.querySelector('.attribution');
    if (attr) attr.textContent = attribution.join(' · ');
  }

  setTrainCount(active: number, total: number): void {
    const calendars = calendarCandidates(this.state.day).join(' / ');
    this.countEl.textContent = `${active} trains running · ${total} scheduled · ${calendars}`;
  }

  sync(): void {
    this.timeEl.textContent = formatServiceTime(this.state.sec);
    // Between midnight and 05:00 the network is genuinely near-empty. Without
    // this the view just looks broken, so the clock has to say why.
    this.timeEl.classList.toggle('quiet', isQuietHour(this.state.sec));
    this.dayEl.textContent = formatServiceDay(this.state.day);
    this.playButton.textContent = this.state.rate === 0 ? '▶' : '❚❚';
    if (document.activeElement !== this.scrubber) {
      this.scrubber.value = String(Math.floor(this.state.sec));
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    const d = this.state.day;
    const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (
      document.activeElement !== this.dateInput &&
      this.dateInput.value !== iso
    ) {
      this.dateInput.value = iso;
    }
    for (let i = 0; i < this.rateButtons.length; i++) {
      this.rateButtons[i]!.classList.toggle(
        'active',
        this.state.rate === RATES[i],
      );
    }
  }
}
