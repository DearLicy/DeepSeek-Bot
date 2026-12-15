import type { Profile } from './profiles.js'

const paths = {
  power:'M12 3v9 M6.5 5.5a9 9 0 1 0 11 0',
  edit:'M13 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8 M9 15l1-4 9-9 3 3-9 9z',
  plus:'M5 12h14 M12 5v14',
  monitor:'M4 4h16a1 1 0 0 1 1 1v11H3V5a1 1 0 0 1 1-1 M12 16v4 M8 20h8',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15l6 6',
  blocks:'M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z',
  close:'M6 6l12 12M6 18L18 6',
  chat:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6q0-2 2-2Z',
  check:'M4 12l5 5L20 6',
}
export function Icon({name}:{name:keyof typeof paths}) {
  return <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
}
export function Avatar({bot}:{bot:Profile}) {
  return <span className="bot-avatar" style={{backgroundColor:'var(--identity-' + bot.color + ')'}} aria-hidden="true">{bot.id === 'main' ?
    <svg viewBox="0 0 40 40" fill="none" width="90%" height="90%">
      <path d="M8 11h13c8 0 12 4 12 10s-5 11-12 11h-6l-5 4v-6C5 28 4 22 5 18c6 7 16 7 21 1-2 1-5 2-8 1C12 19 10 15 8 11Z" fill="white"/>
      <path d="M21 16c0-6 4-10 11-11-1 4-3 8-11 11Z" fill="#bceaff"/>
    </svg> : bot.name.slice(0,1).toUpperCase()}</span>
}
