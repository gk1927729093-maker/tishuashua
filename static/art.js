// 通用图标使用 24 单位的同一套圆角笔画；重点入口另用有体积感的色彩图形。
const paths = {
  bulletin:'M4 16.5c1-1.3 1.6-3.1 1.6-6a6.4 6.4 0 0 1 12.8 0c0 2.9.6 4.7 1.6 6a1.2 1.2 0 0 1-1 1.9H5a1.2 1.2 0 0 1-1-1.9ZM9.8 21c1 .8 3.4.8 4.4 0M12 3.7V2',
  home:'M3 10.4c0-1.1.4-1.8 1.4-2.6l5.7-4.4a3 3 0 0 1 3.8 0l5.7 4.4c1 .8 1.4 1.5 1.4 2.6v7.2c0 2.3-1.4 3.4-3.6 3.4H6.6C4.4 21 3 19.9 3 17.6z M9.4 16.6h5.2',
  banks:'M5.2 3.5h3.6a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5.2a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z M14.6 4.4l1.9-.4a2 2 0 0 1 2.4 1.5l2.4 12.1a2 2 0 0 1-1.6 2.4l-1.9.4a2 2 0 0 1-2.4-1.6L13 6.7a2 2 0 0 1 1.6-2.3z M5.9 7.5h2.2M16 8l1.1-.2',
  wrong:'M5.2 20.8V4.6m0 .8c5-4.8 8.8 3.1 14.1-1.2v10.5C14 19 10.2 11 5.2 15.9',
  stats:'M4.5 19V11m7.5 8V4.5M19.5 19v-6',
  members:'M13.4 7.8A3.9 3.9 0 1 1 5.6 7.8a3.9 3.9 0 0 1 7.8 0ZM2.7 19.7c0-3.1 2.9-5.2 6.8-5.2s6.8 2.1 6.8 5.2M17 6.1a3.3 3.3 0 0 1 0 6.4m1 2.2c2.1.9 3.1 2.5 3.1 4.3',
  me:'M16.1 7.1a4.1 4.1 0 1 1-8.2 0 4.1 4.1 0 0 1 8.2 0z M4 19.2c0-3 3.5-5 8-5s8 2 8 5c0 1.7-2.5 1.9-8 1.9s-8-.2-8-1.9z',
  back:'M14.8 4.4 7.4 12l7.4 7.6', next:'M9 5.5 15.4 12 9 18.5', down:'m5.5 9 6.5 6.5L18.5 9',
  arrow:'M4 12h16m-7-7 7 7-7 7', up:'M12 20V4m-7 7 7-7 7 7',
  search:'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0zm-2 5 5.3 5.3',
  add:'M5 12h14M12 5v14', minus:'M5 12h14', close:'m6 6 12 12M18 6 6 18',
  check:'m4.5 12 5.3 5.3L19.7 7', error:'M12 6.8v6.5M12 17h.01M21.2 12a9.2 9.2 0 1 1-18.4 0 9.2 9.2 0 0 1 18.4 0z',
  verified:'M21.2 12a9.2 9.2 0 1 1-18.4 0 9.2 9.2 0 0 1 18.4 0zM8 12l2.7 2.7L16.5 9',
  download:'M12 3v11m-4.6-4.5L12 14l4.6-4.5M4 15v2.5A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V15',
  upload:'M12 15V3m-4.5 4.5L12 3l4.5 4.5M4 15v2.5A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V15',
  edit:'m4 16 12.5-12.4a2 2 0 0 1 2.9 0l1 1a2 2 0 0 1 0 2.9L8 20l-5 1zM14 6l4 4M13 21h8',
  delete:'M3.5 6.5h17m-15 0 .9 12a2.5 2.5 0 0 0 2.5 2.3h6.2a2.5 2.5 0 0 0 2.5-2.3l.9-12M9 6V4a1.2 1.2 0 0 1 1.2-1.2h3.6A1.2 1.2 0 0 1 15 4v2m-5 5v5m4-5v5',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM12 6.6v5.6l3.7 2.2',
  timer:'M20.4 13.3a8.4 8.4 0 1 1-16.8 0 8.4 8.4 0 0 1 16.8 0zM9.5 2h5M12 5V2m0 11.3 3.3-3.4M20 4.6l-1.8 1.9',
  bookmark:'M5.2 6.2C5.2 4 6.4 3 8.4 3h7.2c2 0 3.2 1 3.2 3.2v13.4c0 1.1-.7 1.5-1.6.9L12 17l-5.2 3.5c-.9.6-1.6.2-1.6-.9z',
  history:'M3.8 9a8.5 8.5 0 1 1 .5 7.3M3 4.6V10h5.4M12 7.5v4.8l3 1.9',
  copy:'M11 8h7q3 0 3 3v7q0 3-3 3h-7q-3 0-3-3v-7q0-3 3-3zM4 15q-1-1-1-3V6q0-3 3-3h6q2 0 3 1',
  share:'M12 14V2.5M7.7 7 12 2.5 16.3 7M7 10H6q-2 0-2 2v6q0 3 3 3h10q3 0 3-3v-6q0-2-2-2h-1',
  plaza:'M20 11.8a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM4.3 10C-3.6 17 2.4 19.4 13.5 14.5S24 5 17.5 6.4',
  cloud:'M7 18.5a4.5 4.5 0 1 1-.4-9A6.6 6.6 0 0 1 19 10a4.4 4.4 0 0 1-1.5 8.5z',
  spark:'M10 4q1.8 8 8 9-6.5 1-8 8-1-7-8-8 7-1 8-9ZM18.6 2v6M15.6 5h6',
  more:'M5 12h.01M12 12h.01M19 12h.01',
  file:'M6.8 2.8h6.5l5.9 6v9.8q0 2.6-2.6 2.6H7q-2.6 0-2.6-2.6V5.4q0-2.6 2.4-2.6zM13 3v4q0 2 2 2h4M8.5 13h7m-7 3.5h4',
  folder:'M3 7q0-2.5 2.5-2.5H10l2.5 2.7h6q2.5 0 2.5 2.5v7.1q0 2.7-2.7 2.7H5.7Q3 19.5 3 16.8zM3 10h18',
  note:'M9 5H6Q3 5 3 8v10q0 3 3 3h11q3 0 3-3v-3M16.5 3.5a2.5 2.5 0 0 1 3.6 3.6l-8.6 8.6L7 17l1-4.7z',
  list:'M9.3 5.6h11M9.3 12h11M9.3 18.4h11M4 5.6h.1M4 12h.1M4 18.4h.1',
  grid:'M3 5a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM14 5a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2zM3 16a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM14 16a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2z',
  filter:'M3 7h3m5 0h10m-18 10h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0zM18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0z',
  target:'M20.6 11a8.6 8.6 0 1 1-7.2-7.5M16.2 12a4.2 4.2 0 1 1-4.2-4.2M12 12l6-6m-.6.6V3.8L20 1.7v2.4h2.3l-2.2 2.5z',
  moon:'M20.6 14a8.9 8.9 0 0 1-12-11 9.2 9.2 0 1 0 12 11Z',
  sun:'M16.4 12a4.4 4.4 0 1 1-8.8 0 4.4 4.4 0 0 1 8.8 0zM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  text:'M2 18 8 5l6 13M4.5 13h7M16 10h6m-3 0v8',
  refresh:'M4 8a8.8 8.8 0 0 1 16.2.5M4 3.5V9h5.3M20 16a8.8 8.8 0 0 1-16.2-.5M20 20.5V15h-5.3',
  random:'M3 6h2c6 0 8 12 14 12h2m-3-3 3 3-3 3M3 18h2c2 0 3-.9 4.4-2.5m4.8-7C16 6.2 17 6 19 6h2m-3 3 3-3-3-3',
  link:'M10 7.3l2.8-2.9a4.8 4.8 0 0 1 6.8 6.8L17 14m-3 2.7-2.8 2.9a4.8 4.8 0 1 1-6.8-6.8L7 10m1.5 5.5 7-7',
  calendar:'M8 5V2.5M16 5V2.5M3.5 10h17m-14-5h11q3 0 3 3v10q0 3-3 3h-11q-3 0-3-3V8q0-3 3-3zm1 9h.2m4.2 0h.2m4.2 0h.2m-9 3.5h.2m4.2 0h.2',
  play:'M6.7 5.2c0-1.6 1.6-2.3 3-1.4l10 6.5c1.4.9 1.4 2.5 0 3.4l-10 6.5c-1.4.9-3 .2-3-1.4z',
  flame:'M12 2c-1.4 5.4-7.5 7.7-7.5 13A7.5 7.5 0 0 0 19.4 14 10 10 0 0 0 17 8l-1.3 2.6Q15.5 5.6 12 2z',
  phone:'M8 2.5h8q2.5 0 2.5 2.5v14q0 2.5-2.5 2.5H8q-2.5 0-2.5-2.5V5Q5.5 2.5 8 2.5Zm2.5 15.8h3',
  info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM12 11v5.5m0-9h.01',
  speed:'M4 6l7.5 6L4 18zm9 0 7.5 6-7.5 6z',
  pause:'M8 5v14m8-14v14',
};

export function icon(name, size=22, solid=false) {
  const thick = {more:3.6,stats:3.6,pause:3.4,check:2.25,back:2.1}[name] || 1.9;
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${solid || name==='play' ? 'currentColor':'none'}" stroke="currentColor" stroke-width="${thick}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name] || paths.file}"/></svg>`;
}

let seq=0;
export function glassIcon(name, tone='blue') {
  const id = 'l'+ ++seq;
  const palette = {pink:['#ffa2c5','#fa6187','#ec396e'],blue:['#72DBFF','#2277FF','#154DDE'],purple:['#D8ABFF','#9566FF','#6C44EF'],orange:['#FFD98B','#FF9C39','#FF662C'],green:['#72F0CC','#1EC5A2','#08A488']};
  const [a,b,c]=palette[tone] || palette.blue;
  const fig = {
    memorize:'<rect x="9" y="9" width="46" height="46" rx="15" fill="url(#x)" transform="rotate(-8 32 32)" opacity=".32"/><rect x="10" y="10" width="45" height="45" rx="14" fill="url(#x)"/><path d="M18 22 Q25 20 31 24 V44 Q25 40 18 42 Z M46 22 Q39 20 33 24 V44 Q39 40 46 42 Z" fill="#fff" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/><path d="M40 20v13l-2.5-2-2.5 2V21" fill="#ffadc2"/>',
    order:'<rect x="16" y="10" width="36" height="43" rx="11" transform="rotate(11 34 32)" opacity=".5" fill="url(#x)"/><rect x="9" y="12" width="37" height="43" rx="11" fill="url(#x)"/><path d="M17.5 24h1m6.5 0h12m-19.5 9h1m6.5 0h12m-19.5 9h1m6.5 0h8" stroke="white" stroke-linecap="round" stroke-width="3.4"/>',
    random:'<g transform="rotate(-10 31 32)"><rect x="9" y="10" width="45" height="45" rx="14" fill="url(#x)"/><path d="M18 24h3c10 0 10 17 19 17h5m-4-4 4 4-4 4M18 41h3c3 0 5-1.5 7-4m7-9c1.5-2.3 3.5-4 6-4h4m-4 4 4-4-4-4" fill="none" stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="3.7"/></g>',
    wrong:'<path d="M11 13c0-3 3-5 7-5h27c5 0 7 2 7 7v31c0 6-2 8-7 8H18c-5 0-7-3-7-8Z" transform="rotate(10 31 31)" fill="url(#x)" opacity=".45"/><path d="M9 21q0-9 10-9h19q10 0 10 10v31L28.5 43 9 53Z" fill="url(#x)" stroke="url(#x)" stroke-linejoin="round" stroke-width="4"/><path stroke="white" stroke-width="4.6" stroke-linecap="round" d="M28.5 20v9m0 7v.1"/>',
    exam:'<path d="M27 6h10M32 6v7M48 18l4-5" fill="none" stroke="url(#x)" stroke-linecap="round" stroke-width="5"/><circle cx="32" cy="35" r="22.4" fill="url(#x)"/><path d="M32 20a15 15 0 0 1 14 20L32 35Z" fill="white" opacity=".27"/><path d="M32 24v11l8 5" fill="none" stroke="white" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>',
  }[name];
  return `<svg class="quick-art" width="60" height="60" aria-hidden="true" viewBox="0 0 64 64" style="--glow:${b}"><defs><linearGradient id="${id}" x1=".18" y1=".01" x2=".72" y2="1"><stop stop-color="${a}"/><stop offset=".59" stop-color="${b}"/><stop offset="1" stop-color="${c}"/></linearGradient></defs>${fig.replace(/#x/g, '#'+id)}</svg>`;
}
