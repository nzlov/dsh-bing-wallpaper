export const FACING_BEARINGS = { east: 90, west: 270, south: 180, north: 0 };
const radians = Math.PI / 180;
const minutesPerDay = 24 * 60;

export function relativeBearing(degrees, facing) {
  return (degrees - FACING_BEARINGS[facing]) * radians;
}

function clockMinutes(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

export function windowLightOrbit(facing, time, scheme, dayStart, nightStart) {
  let dawn = clockMinutes(dayStart), dusk = clockMinutes(nightStart);
  if (dawn === null || dusk === null || dawn === dusk) {
    dawn = 6 * 60;
    dusk = 18 * 60;
  }
  const dayLength = (dusk - dawn + minutesPerDay) % minutesPerDay;
  const now = time.getHours() * 60 + time.getMinutes();
  const sinceDawn = (now - dawn + minutesPerDay) % minutesPerDay;
  const inDay = sinceDawn < dayLength;
  const day = scheme === 'light' || (scheme !== 'dark' && inDay);
  // Retrace the same arc overnight so a theme change keeps the light in place.
  const progress = inDay ? sinceDawn / dayLength : (minutesPerDay - sinceDawn) / (minutesPerDay - dayLength);
  const altitude = Math.sin(Math.PI * progress);
  const bearing = relativeBearing(90 + 180 * progress, facing);
  const exposure = Math.max(0, (Math.cos(bearing) + .2) / 1.2);
  const lightLevel = day ? altitude : .24 + .40 * altitude;
  return {
    day, altitude,
    x: 50 + 50 * Math.sin(bearing),
    y: 23 - 31 * altitude,
    intensity: exposure * Math.min(1, lightLevel * 10) * (.48 + .52 * lightLevel) * (day ? 1 : .52),
  };
}
