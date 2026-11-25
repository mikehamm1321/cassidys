import { MAX_NOTE_LENGTH } from '../builder/state';

/**
 * The phrases staff tap instead of typing (owner's note 2, 2026-11-25). They are only a comment
 * on the ticket: "On account" has no payment logic. One list, so it can become a back-office
 * setting later.
 */
export const NOTE_PRESETS: readonly string[] = [
  'Crispy',
  'Extra sauce',
  'Pesto as sauce',
  'Pesto as topping',
  'On account',
];

function parts(note: string): string[] {
  return note
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** Whether the note already holds this whole phrase, whatever its case. */
export function noteHasPhrase(note: string, phrase: string): boolean {
  const wanted = phrase.toLowerCase();
  return parts(note).some((part) => part.toLowerCase() === wanted);
}

/**
 * A tap adds the phrase to the note, comma separated; a second tap takes it out. Typed text
 * stays. An add that would pass the note's maximum length changes nothing.
 */
export function toggleNotePhrase(
  note: string,
  phrase: string,
  max: number = MAX_NOTE_LENGTH,
): string {
  const wanted = phrase.toLowerCase();
  const all = parts(note);
  if (all.some((part) => part.toLowerCase() === wanted)) {
    return all.filter((part) => part.toLowerCase() !== wanted).join(', ');
  }
  const next = [...all, phrase].join(', ');
  return next.length > max ? note : next;
}

export function NotePresets({
  note,
  onChange,
  maxLength = MAX_NOTE_LENGTH,
}: {
  note: string;
  onChange: (note: string) => void;
  maxLength?: number | undefined;
}) {
  return (
    <div className="pos-note-presets" role="group" aria-label="Note presets">
      {NOTE_PRESETS.map((phrase) => {
        const on = noteHasPhrase(note, phrase);
        return (
          <button
            key={phrase}
            type="button"
            className={on ? 'pos-note-preset pos-note-preset-on' : 'pos-note-preset'}
            aria-pressed={on}
            onClick={() => {
              onChange(toggleNotePhrase(note, phrase, maxLength));
            }}
          >
            {phrase}
          </button>
        );
      })}
    </div>
  );
}
