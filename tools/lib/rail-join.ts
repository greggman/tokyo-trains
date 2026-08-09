/**
 * N02 line name -> ODPT railway.
 *
 * The join is by Japanese display string because that is all N02 carries (see
 * docs/data-sources.md §5); it is inherently fuzzy, so it lives here as an
 * explicit reviewed table rather than a clever matcher that would fail silently.
 *
 * Colours come from `odpt:color` where published. Arakawa and Nippori-Toneri
 * publish none, so those two are the operators' own line colours, hand-entered.
 */
export interface RailJoin {
  n02Operator: string;
  n02Line: string;
  railway: string;
  color: string;
}

export const RAIL_JOIN: RailJoin[] = [
  {
    n02Operator: '東京都',
    n02Line: '1号線浅草線',
    railway: 'odpt.Railway:Toei.Asakusa',
    color: '#FF535F',
  },
  {
    n02Operator: '東京都',
    n02Line: '6号線三田線',
    railway: 'odpt.Railway:Toei.Mita',
    color: '#0067B0',
  },
  {
    n02Operator: '東京都',
    n02Line: '10号線新宿線',
    railway: 'odpt.Railway:Toei.Shinjuku',
    color: '#9FB01C',
  },
  {
    n02Operator: '東京都',
    n02Line: '12号線大江戸線',
    railway: 'odpt.Railway:Toei.Oedo',
    color: '#CF3366',
  },
  {
    n02Operator: '東京都',
    n02Line: '荒川線',
    railway: 'odpt.Railway:Toei.Arakawa',
    color: '#E85298',
  },
  {
    n02Operator: '東京都',
    n02Line: '日暮里・舎人ライナー',
    railway: 'odpt.Railway:Toei.NipporiToneri',
    color: '#E7B300',
  },
];

export const railJoinKey = (operator: string, line: string) =>
  `${operator} ${line}`;

/** Lines we have geometry but no timetable for. Drawn dimmed; never left blank. */
export const UNSCHEDULED_COLOR = '#4A5A70';

export function hexToLinear(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  const srgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => v / 255);
  // sRGB -> linear: the renderer works in linear and the swapchain resolves out.
  return srgb.map(c =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
}
