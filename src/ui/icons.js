// Hand-drawn inline SVG for the HUD: the control icons. Everything is a plain string (static,
// trusted markup) so the HUD can be built with innerHTML and nothing has to be downloaded.
//
// 24 × 24 viewBox, monoline (stroke = currentColor, round caps and joins): the icons pick up the ink
// colour of whatever button they sit in.

// A chibi koi seen from above, on a 48 × 48 viewBox. Its outlines were plotted from a spine curve +
// a width profile, then rounded to 0.1 units.
const KOI = {
  body: 'M32.2 9.2C31.4 9.6 30.7 10.1 30.1 10.6C29.5 11.1 28.9 11.7 28.4 12.2C27.8 12.7 27.3 13.2 26.9 13.6C26.5 14 26.1 14.3 25.9 14.6C25.7 14.8 25.5 14.9 25.5 15.2C25.4 15.6 25.7 16 25.6 16.5C25.6 17 25.3 17.5 25.2 18.3C25 19.1 25.1 20.3 24.7 21.2C24.3 22.2 23.6 23.1 22.9 24C22.2 25 21.3 26.1 20.5 27C19.6 27.9 18.5 28.8 17.9 29.3C17.3 29.8 16.8 29.4 16.7 30C16.7 30.5 17.3 32.1 17.6 32.5C18 32.9 18.2 32.3 19.1 32.2C19.9 32.1 21.4 31.9 22.8 31.7C24.2 31.4 25.8 31.1 27.3 30.7C28.7 30.2 30 29.5 31.5 28.9C32.9 28.2 34.6 27.7 35.8 26.7C37.1 25.7 38 24.3 38.9 22.8C39.8 21.4 40.7 19.4 41 18C41.4 16.6 41.2 15.4 40.9 14.3C40.7 13.2 40.1 12 39.5 11.2C38.8 10.3 38 9.7 37.2 9.3C36.4 8.8 35.4 8.7 34.6 8.7C33.8 8.7 32.9 8.9 32.2 9.2Z',
  tailA: 'M18.9 29.8C18.6 28.7 17.1 27.3 16.1 25.9C15 24.5 14.5 22.9 13.2 22.2C11.8 21.4 10.1 21.7 8.7 21.8C7.4 21.8 6.3 21.7 5.9 22.3C5.5 22.9 5.9 24 6.5 25.1C7 26.3 7.6 27.7 8.8 28.6C10.1 29.6 11.6 29.6 13.2 30.2C14.8 30.8 16.6 31.8 17.6 31.7C18.7 31.6 19.2 30.8 18.9 29.8Z',
  tailB: 'M17.6 30.1C16.7 30 15.1 31 13.6 31.5C12.2 32 10.8 32 9.7 32.9C8.6 33.8 8.1 35.1 7.7 36.2C7.2 37.2 6.8 38.2 7.2 38.8C7.6 39.4 8.7 39.3 9.9 39.3C11.1 39.3 12.7 39.7 13.9 39C15.1 38.3 15.5 36.8 16.4 35.5C17.3 34.2 18.7 32.9 18.9 31.9C19.1 30.9 18.6 30.2 17.6 30.1Z',
  finL: 'M25.7 15.1C25 15.1 24.8 16.2 24.2 16.8C23.5 17.3 22.7 17.5 22.2 18C21.7 18.6 21.6 19.3 21.6 20C21.6 20.7 21.9 21.5 22.4 21.9C23 22.3 23.8 22.3 24.5 22.2C25.2 22 25.8 21.6 26.2 21C26.6 20.4 26.5 19.5 26.8 18.7C27.2 18 28.1 17.4 27.9 16.8C27.7 16.1 26.4 15.1 25.7 15.1Z',
  finR: 'M37.8 19.5C37.3 19.9 37.9 20.9 37.8 21.7C37.7 22.6 37.1 23.3 37.2 24C37.2 24.8 37.5 25.4 38.1 25.9C38.6 26.3 39.3 26.8 40 26.7C40.6 26.6 41.2 26.1 41.6 25.5C42 24.9 42.2 24.2 42.1 23.5C42 22.7 41.3 22.2 41.1 21.4C40.8 20.6 41.1 19.5 40.6 19.2C40 18.9 38.3 19 37.8 19.5Z',
};

const KOI_SILHOUETTE = `<path d="${KOI.tailA}"/><path d="${KOI.tailB}"/><path d="${KOI.finL}"/><path d="${KOI.finR}"/><path d="${KOI.body}"/>`;

const icon = (body, extra = '') =>
  `<svg class="icon ${extra}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

export const ICONS = {
  /** The koi silhouette, for the population count. */
  koi: icon(`<g transform="translate(-2.9 -3.1) scale(.62)" fill="currentColor" stroke="none">${KOI_SILHOUETTE}</g>`, 'icon--koi'),
  plus: icon(`<path d="M12 5.5v13M5.5 12h13"/>`, 'icon--plus'),
  soundOn: icon(
    `<path d="M3.8 9.7v4.6c0 .4.3.7.7.7h2.3l3.9 3.2c.5.4 1.1 0 1.1-.5V6.3c0-.6-.7-.9-1.1-.5L6.8 9H4.5c-.4 0-.7.3-.7.7z" fill="currentColor" fill-opacity=".18"/>` +
      `<path class="icon__wave icon__wave--1" d="M15.3 9.3c1.3 1.5 1.3 3.9 0 5.4"/>` +
      `<path class="icon__wave icon__wave--2" d="M17.9 6.7c2.8 3 2.8 7.6 0 10.6"/>`,
    'icon--sound-on',
  ),
  soundOff: icon(
    `<path d="M3.8 9.7v4.6c0 .4.3.7.7.7h2.3l3.9 3.2c.5.4 1.1 0 1.1-.5V6.3c0-.6-.7-.9-1.1-.5L6.8 9H4.5c-.4 0-.7.3-.7.7z"/>` +
      `<path d="M15.8 9.6l4.8 4.8M20.6 9.6l-4.8 4.8"/>`,
    'icon--sound-off',
  ),
  fullscreen: icon(
    `<path d="M4.5 9.3V6.2c0-.9.8-1.7 1.7-1.7h3.1M14.7 4.5h3.1c.9 0 1.7.8 1.7 1.7v3.1M19.5 14.7v3.1c0 .9-.8 1.7-1.7 1.7h-3.1M9.3 19.5H6.2c-.9 0-1.7-.8-1.7-1.7v-3.1"/>`,
    'icon--fullscreen',
  ),
  fullscreenExit: icon(
    `<path d="M9.3 4.5v3.1c0 .9-.8 1.7-1.7 1.7H4.5M19.5 9.3h-3.1c-.9 0-1.7-.8-1.7-1.7V4.5M14.7 19.5v-3.1c0-.9.8-1.7 1.7-1.7h3.1M4.5 14.7h3.1c.9 0 1.7.8 1.7 1.7v3.1"/>`,
    'icon--fullscreen-exit',
  ),
  eye: icon(
    `<path d="M2.6 12c1.9-3.7 5.4-6 9.4-6s7.5 2.3 9.4 6c-1.9 3.7-5.4 6-9.4 6s-7.5-2.3-9.4-6z"/><circle cx="12" cy="12" r="2.8" fill="currentColor" fill-opacity=".2"/>`,
    'icon--eye',
  ),
  eyeOff: icon(
    `<path d="M9.5 6.4C10.3 6.1 11.1 6 12 6c4 0 7.5 2.3 9.4 6-.6 1.2-1.4 2.2-2.3 3.1M6.2 7.5C4.7 8.6 3.5 10.1 2.6 12c1.9 3.7 5.4 6 9.4 6 1.8 0 3.5-.5 5-1.3"/>` +
      `<path d="M10 10.1a2.8 2.8 0 0 0 3.9 3.9"/><path d="M4 4l16 16"/>`,
    'icon--eye-off',
  ),
  /** Hint glyphs */
  drag: icon(`<path d="M3 13.5c2.2-3.4 4.3-3.4 6.3 0s4.2 3.4 6.3 0 4.2-3.4 5.4-1.2"/><circle cx="3" cy="13.5" r="1.2" fill="currentColor" stroke="none"/>`, 'icon--drag'),
};
