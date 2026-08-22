/**
 * The disclaimer shown on first paint.
 *
 * This view looks far more authoritative than it is. It is dark, precise, moves
 * smoothly, and draws trains at named platforms 38 m underground — everything
 * about the presentation says "measured". Most of it is not: 141 of the 147 lines
 * run schedules we invented, the track alignments are corridor centrelines rather
 * than individual rails, and the only station modelled inside is Shinjuku.
 *
 * So the caveats go in front of the map rather than in a footnote. Someone who
 * reads this and then looks is well served; someone who sees the map first and
 * finds out later has been misled by us.
 *
 * Shown every load, not once. A "don't show again" would defeat the point for
 * exactly the person most likely to quote the thing as fact.
 */

export interface Caveat {
  title: string;
  detail: string;
}

export function showAbout(caveats: Caveat[]): void {
  const existing = document.querySelector('#about');
  if (existing) {
    existing.classList.remove('hidden');
    return;
  }

  const overlay = document.createElement('div');
  // Marks this as covering the map; see modalIsOpen in scene/controls.ts.
  overlay.dataset['modal'] = '';
  overlay.id = 'about';
  overlay.innerHTML = `
    <div class="about-panel" role="dialog" aria-modal="true"
         aria-labelledby="about-title">
      <h1 id="about-title">Tokyo, roughly</h1>
      <p class="lede">
        This is a sketch, not a survey. It is accurate enough to show you the
        shape and the sheer size of Tokyo's railways — most of which are private
        companies, not one public system — and wrong in a lot of details.
      </p>
      <ul class="caveats"></ul>
      <p class="close-note">
        Everything here is built from open data. Sources are credited at the
        bottom of the screen.
      </p>
      <button class="about-dismiss">Show me the map</button>
    </div>
  `;

  const list = overlay.querySelector('.caveats')!;
  for (const caveat of caveats) {
    const item = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = caveat.title;
    item.append(title, document.createTextNode(` ${caveat.detail}`));
    list.appendChild(item);
  }

  const dismiss = () => overlay.classList.add('hidden');
  overlay.querySelector('.about-dismiss')!.addEventListener('click', dismiss);
  // Clicking the backdrop dismisses; clicking the panel must not.
  overlay.addEventListener('click', event => {
    if (event.target === overlay) dismiss();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') dismiss();
  });

  document.body.appendChild(overlay);
  overlay.querySelector<HTMLButtonElement>('.about-dismiss')?.focus();
}

/**
 * What the map gets wrong, worst first.
 *
 * Counts are passed in rather than written here so they cannot drift away from
 * what was actually built.
 */
export function caveats(counts: {
  syntheticLines: number;
  totalLines: number;
  trackOnlyLines: number;
  complexes: number;
}): Caveat[] {
  return [
    {
      title: 'Only Toei runs to a real timetable.',
      detail:
        `Six of the ${counts.totalLines} lines have published times — they are ` +
        'the only ones anyone serves without an API key. Another ' +
        `${counts.syntheticLines} run schedules we made up: a plausible regular ` +
        'service, not real departures. They are drawn lighter and thinner, and ' +
        'no train on them is a train you could catch.',
    },
    {
      title: 'The tracks are approximate.',
      detail:
        'Lines follow the national rail dataset, which records one centreline ' +
        'per corridor rather than each track, so up and down trains are ' +
        'separated by drawing them a car-width apart rather than by real ' +
        'geometry. Nothing lines up exactly with buildings, roads or platforms.',
    },
    {
      title: 'Depth is only known where a station is mapped.',
      detail:
        `Only ${counts.complexes} station complexes are modelled inside, so ` +
        'trains dive to the right platform there and run at the surface ' +
        'everywhere else. Heights are true to scale, but the levels are only ' +
        'as accurate as OpenStreetMap says they are, one level is assumed to ' +
        'be one fixed depth, and how much of a station is mapped at all varies ' +
        'a lot between them.',
    },
    {
      title: 'Some lines carry no trains at all.',
      detail:
        `The remaining ${counts.trackOnlyLines} are drawn as track only. Their ` +
        'station order could not be recovered from the source geometry, and ' +
        'running invented trains down a route we cannot put in order would be ' +
        'worse than running none.',
    },
    {
      title: 'Small things are guessed.',
      detail:
        'Carriage counts and dimensions are estimates — no open dataset ' +
        'publishes them per line. Station markers cluster nearby platforms. ' +
        'Shinkansen run far sparser here than in reality.',
    },
  ];
}
