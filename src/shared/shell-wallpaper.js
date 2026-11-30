// The frame and conversation paint their own backing over the document.
export function shellWallpaperStyles(body = 'body') {
  const frame = `${body} div:has(> [data-shell-overlay])`;
  return { frame, css: `
${body}{background-color:transparent!important}
${frame},
html[data-windows-titlebar] ${frame},
${frame} > div:has(> div > [data-slot="main"]),
${frame} > :is([data-rightbar-col],[data-shell-bottom]),
${body} [data-slot="main.conversation"] > [data-phase]{background-color:transparent}
${body} [data-conversation-content][data-content-phase="active"] [data-composer-seat]{background:none}
` };
}

export const { frame: SHELL_FRAME, css: SHELL_WALLPAPER_CSS } = shellWallpaperStyles();
