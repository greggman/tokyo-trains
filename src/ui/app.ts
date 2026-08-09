/**
 * DOM overlay: clock, coverage legend, attribution. Plain DOM, no framework.
 */
import {
  DAY_SEC,
  formatServiceDay,
  formatServiceTime,
  calendarCandidates,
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

export interface LegendEntry {
  label: string;
  color: [number, number, number];
  hasSchedule: boolean;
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
          <button class="now">now</button>
        </div>
        <input class="date" type="date" />
        <input class="scrub" type="range" min="0" max="${DAY_SEC - 1}" step="1" />
        <div class="row rates"></div>
        <div class="count"></div>
      </div>
      <div class="panel places">
        <button class="focus-complex">Shinjuku complex</button>
        <button class="focus-network">Whole network</button>
      </div>
      <div class="panel legend"><div class="entries"></div></div>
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
   * Vertical exaggeration toggle. It is a distortion, so it is a visible control
   * rather than a hidden constant — and it says what it does when off, too.
   */
  setVerticalToggle(factor: number, onChange: (on: boolean) => void): void {
    const host = document.querySelector('.places');
    if (!host) return;

    const label = document.createElement('label');
    label.className = 'vtoggle';
    label.title =
      'A station complex is far wider than it is deep, so at true scale the ' +
      'layering collapses into a plane. Stretching height makes it readable.';

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = true;

    const text = document.createElement('span');
    const sync = () => {
      text.textContent = box.checked ? `depth ×${factor}` : 'true depth';
    };
    sync();

    box.addEventListener('change', () => {
      sync();
      onChange(box.checked);
    });

    label.append(box, text);
    host.appendChild(label);
  }

  /** Wire the two framing shortcuts. Search and a full selector arrive in M5. */
  onFocus(complex: () => void, network: () => void): void {
    document
      .querySelector('.focus-complex')
      ?.addEventListener('click', complex);
    document
      .querySelector('.focus-network')
      ?.addEventListener('click', network);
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

  setLegend(entries: LegendEntry[], attribution: string[]): void {
    const host = document.querySelector('.legend .entries');
    if (!host) return;
    host.innerHTML = '';
    for (const e of entries) {
      const row = document.createElement('div');
      row.className = 'entry' + (e.hasSchedule ? '' : ' muted');
      row.innerHTML =
        `<span class="swatch" style="background:${linearToCss(e.color)}"></span>` +
        '<span class="label"></span>';
      row.querySelector('.label')!.textContent = e.label;
      host.appendChild(row);
    }
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = this.syntheticNote;
    host.appendChild(note);

    const attr = document.querySelector('.attribution');
    if (attr) attr.textContent = attribution.join(' · ');
  }

  setTrainCount(active: number, total: number): void {
    const calendars = calendarCandidates(this.state.day).join(' / ');
    this.countEl.textContent = `${active} trains running · ${total} scheduled · ${calendars}`;
  }

  sync(): void {
    this.timeEl.textContent = formatServiceTime(this.state.sec);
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
