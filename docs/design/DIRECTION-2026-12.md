# Design direction: station signage (December 2026)

Status: accepted. It builds on [the transit map](DIRECTION-2026-11.md) of November and replaces its
colours, sizes, top bar and page layouts. The words, the station symbols and the rule "a status is a
colour, a shape and a word" stay as they are there.

## What changed, and why

The map was the right idea and the pages around it did not follow it: pale outlined boxes, small grey
text, a teal night theme, four figures in a row at the top of every page. The console now looks like
the thing it borrows from. The name is NeroNet, so the sign is black enamel, and the band under it is
the solid yellow of wayfinding.

NeroNet is for people who care about their privacy, at home and in small groups. The console speaks to
one person who runs a network, not to a department.

## The parts that carry the identity

1. **The sign bar.** Near-black in both themes, with the wordmark and the groups. The group you are in
   is a yellow plate that runs into the band below.
2. **The band.** The pages of the group are stops on a line; the page you are on is the filled stop.
   This is the navigation of the group, on every screen size. A new page is one entry in
   `routes/navModel.ts` and gets its stop by itself.
3. **Lines that mean something.** A line is drawn only where it says something:
   - on the network map a line is a group, a stop is a device, and the lines that leave the picked
     device show how it reaches the others (`mesh/RouteMap.tsx`, see [the map](mesh-topology.md));
   - a rule is a line between two devices that arrives, or stops at a barrier (`acl/RuleLine.tsx`);
   - a device's sign is a line that goes on, breaks up or ends at the station (`nodes/DeviceSign.tsx`);
   - steps to do are a line laid as far as the work has come (`overview/FirstSteps.tsx`);
   - the entries of a folder of settings are stops on a vertical line (`settings/SettingsTree.tsx`);
   - an empty list is a line with one open stop (`ui/States.tsx`).

Everything else is quiet. If a line would be decoration, leave it out.

## Colour

Tokens are in `console/frontend/src/styles/tokens.css`; `node scripts/design/contrast.mjs` checks them.

- Grounds are neutral grey, not tinted. `sheet` is the page, `plate` is what sits on it. A plate has no
  outline and no shadow: the difference of ground is the edge.
- `signal` (`#FFCC00`) is the only accent: the band, the current stop, the focus ring, the next step.
  Never as text on a light ground, never for a warning.
- `ink` fills the primary button.
- Status colours are for status. "Not measured" is grey, because it is the absence of a colour.
- Two grounds redefine the tokens for what is inside them: `.ground-enamel` (the sign bar, always dark)
  and `.ground-signal` (the band, always ink on yellow). Put a component on one of them and it is right;
  do not write a second set of classes.

## Type

Overpass for every word, Overpass Mono only for keys, addresses and commands.

| Token | Size | Use |
|---|---|---|
| `caption` | 13px | Status words, column heads, notes |
| `body` | 15px | Text, controls |
| `lead` | 17px | The name in a row, the sentence under a title |
| `title` | 22px, bold | The title of a plate |
| `page` | 36px, 28px on a phone, extra bold | The h1 |
| `figure` | 48px, extra bold | The name on a device's sign |

Sentence case. No capitals with letter spacing, no small label above a title.

## Building a page

- Start with `PageHeader`: the title, one sentence only if it tells something the page does not show,
  one primary action.
- Then the thing the person came for. No row of figures at the top: put a count on the filter that
  shows those rows (`Segmented`), or say it in a sentence.
- One plate per subject. No plate inside a plate, no outline inside a plate; separate with space first,
  a hairline second.
- In a table the first column is the name, in `lead` and bold, with its symbol. Leave out a column
  that has nothing to say in any row.
- An item with more than one screen of facts gets a page of its own (`ResponsiveDetail desktop="page"`),
  not a dialog.
- Destructive actions sit at the end, and are red only where they are the point of the plate. In a row
  they are quiet icons with a name.
- Empty, loading and error states come from `ui/States.tsx`. An empty state says what to do next.
- Motion: the line at sign-in is laid once; the map draws its lines once. Nothing else moves unless it
  shows a change. Reduced motion shows the end state.

## Words

- A label is a clear verb or a clear noun. No sentence stands under a button to say what the button does.
- A title is one to three nouns, and the title of a page is the word in the menu. It has no verb and no question,
  except on a page that does one thing ("Add a device"). The question of a confirmation is the only one.
- A label names its field in one to three nouns. A button is a verb, with its object only when the page has
  several; a screen reader always hears both ("Save: Name").
- A sentence stands in sight for four things only: an error, something that gets lost, a warning that is true
  now, the next step. Any other goes behind the small "i", or away.
- One fact stands in one place: no sentence beside a badge that says the same, no warning in every card when one
  above the list says it for all.
- An empty list is one short line ("No services"). A second line only gives the next step.
- One word for one thing: Remove (Italian "Togli") takes away from here, Delete ("Elimina") is for an account, a
  group, a rule; the theme is Light, Dark, Like the device.
- An explanation goes behind the small "i" (`ui/Hint.tsx`): one for each group, one or two short sentences.
  It opens under the mouse, on keyboard focus and at a tap; Escape or a tap elsewhere closes it.
- A state is its value alone, such as a date. Where two words leave a question open, the "i" answers it.
- Always on the page: what an action destroys (in its confirmation), an error, a warning that is true now,
  the step somebody has to do next.
- In the components `hint` goes behind the "i"; `description` and `note` stay on the page.

## Sizes

- From 1280px: full tables, item pages in two columns, section line beside long pages.
- 768 to 1279px: list and detail side by side, touch targets of 44px.
- Under 768px: the groups are in a bar under the thumb, the stops scroll sideways in the band, tables
  become station rows, the primary action sits above the tab bar.
