import { hue, initials } from './nearby'

// A person's initials on a colour of their own (from their ID, so it stays
// the same), with a green dot when they are on the network now.
export default function Avatar({ id, name, size = 'md', live }: { id: string; name: string; size?: 'sm' | 'md' | 'lg'; live?: boolean }) {
  return (
    <span className={`nb-avatar ${size}`} style={{ ['--h' as string]: hue(id) }} aria-hidden="true">
      {initials(name)}
      {live && <span className="nb-avatar-live" />}
    </span>
  )
}
