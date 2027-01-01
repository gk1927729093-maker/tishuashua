// 在首次绘制前应用网站外观。只在用户主动更改时写入独立偏好。
(() => {
  const state = document.documentElement.dataset;
  try {
    const theme = localStorage.getItem('tss_web_theme');
    if (theme === 'dark' || theme === 'light') state.look = theme;
    if (localStorage.getItem('tss_web_motion') === 'off') state.quiet = 'true';
  } catch {}
  state.look ||= 'system';
  state.theme = state.look === 'system'
    ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : state.look;
  document.querySelector('meta[name="theme-color"]').content = state.theme === 'dark' ? '#10141e' : '#edf4ff';
  if ((navigator.deviceMemory || 8) <= 4 || (navigator.hardwareConcurrency || 8) <= 4) state.glass = 'light';
})();
