"use client";
import { useState } from "react";
import { ArrowUpRight, Bookmark, Check, Copy, Folder, Plus, Search, Share2, Star, Trash2, X } from "lucide-react";
import {
  Bubble, Button, EmptyState, Field, FilterChip, FilterRow, IconButton, MediaCard,
  MediaGrid, Prose, Row, SectionHeader, Surface, Tooltip,
} from "@/ui";

const filters = ["All", "Images", "Motion", "Fonts", "Brand kits", "Palettes", "Prompts", "Templates"];
const boards = ["Studio identities", "Opening titles", "Letterforms"];
const answer = `## Start with the mark

Keep the symbol clear at **small sizes**. Try two treatments before choosing a direction.

- Set the mark on a quiet background.
- Check the edges at \`32px\` and \`160px\`.

| Asset | Format | Use |
| --- | --- | --- |
| Symbol | PNG | Avatars |
| Wordmark | PDF | Print |

### Export notes

1. Leave space around the mark.
2. Use [sRGB](https://www.w3.org/TR/css-color-4/) for screens.

\`\`\`css
object-fit: contain;
\`\`\``;

function Specimens({ theme }: { theme: "dark" | "light" }) {
  const [filter, setFilter] = useState("All");
  const [actionState, setActionState] = useState("Ready");
  const actionProps = { busy: actionState === "Busy", disabled: actionState === "Disabled" };
  const [favorite, setFavorite] = useState(false);
  const [saved, setSaved] = useState(true);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(boards[0]);
  const results = boards.filter(board => board.toLowerCase().includes(query.toLowerCase()));
  return (
    <Surface variant="page" className={`theme-${theme} px-panel pt-10 pb-40`}>
      <div className="mx-auto grid max-w-140 grid-cols-1 gap-block">
        <header className="flex items-baseline justify-between">
          <h1 className="text-3xl font-semibold tracking-tight text-white">Stash House</h1>
          <span className="text-sm text-muted-foreground capitalize">{theme}</span>
        </header>

        <div className="grid min-w-0 justify-items-center gap-float">
          <Surface variant="glass" className="w-full max-w-125">
            <SectionHeader action={<IconButton label="New board" icon={Plus} shortcut="N" />}>Recent boards</SectionHeader>
            {results.map(board => (
              <Row key={board} aria-pressed={selected === board} onClick={() => setSelected(board)}>
                <Folder aria-hidden className="size-4" />{board}
                {selected === board && <Check aria-hidden className="ml-auto size-4" />}
              </Row>
            ))}
            {!results.length && <EmptyState>No matching boards</EmptyState>}
            <Row disabled href="/boards"><Folder aria-hidden className="size-4" />Archived</Row>
          </Surface>
          <Surface variant="pill">
            <Search aria-hidden className="size-5" />
            <input type="search" aria-label="Search boards" placeholder="Search boards" value={query}
              onChange={e => setQuery(e.target.value)} className="min-w-0 flex-1 text-base text-white outline-none placeholder:text-muted-foreground" />
            {query && <IconButton label="Clear search" icon={X} onClick={() => setQuery("")} />}
          </Surface>
        </div>

        <FilterRow label="Filter by type">
          {filters.map(name => <FilterChip key={name} selected={filter === name} onClick={() => setFilter(name)}>{name}</FilterChip>)}
          <FilterChip disabled selected={false}>Recipes</FilterChip>
        </FilterRow>

        <section className="grid min-w-0 gap-stack">
          <SectionHeader action={
            <div className="flex items-center">
              {["Ready", "Busy", "Disabled"].map(state => (
                <Button key={state} variant={state === actionState ? "secondary" : "quiet"} size="sm"
                  aria-pressed={state === actionState} onClick={() => setActionState(state)}>{state}</Button>
              ))}
            </div>
          }>Actions</SectionHeader>
          <div className="flex flex-wrap items-center gap-stack">
            <Button {...actionProps} icon={Plus} size="lg">Add item</Button>
            <Button {...actionProps} variant="secondary" icon={Share2}>Share</Button>
            <Button {...actionProps} variant="quiet" size="sm">Cancel</Button>
            <Button {...actionProps} variant="danger" icon={Trash2}>Delete</Button>
          </div>
          <div className="flex flex-wrap items-center gap-stack">
            <Button busy>Saving</Button>
            <Button disabled variant="secondary">Move</Button>
            <Tooltip label="View original" shortcut="O"><Button href="/brand/models/google-gemini.png" variant="quiet" icon={ArrowUpRight}>Open</Button></Tooltip>
            <IconButton label="Save" pressed={saved} onClick={() => setSaved(!saved)} icon={Bookmark} shortcut="S" />
            <IconButton label="Favorite" pressed={favorite} onClick={() => setFavorite(!favorite)} icon={Star} size="md" />
            <IconButton label="Copy link" icon={Copy} size="lg" disabled />
            <IconButton label="Uploading" icon={Plus} busy />
          </div>
        </section>

        <Surface className="grid gap-stack">
          <SectionHeader>Board details</SectionHeader>
          <Field label="Name" defaultValue="Studio identities" />
          <Field as="textarea" rows={2} label="Description" placeholder="Add a note" />
          <Field as="select" label="Workspace" defaultValue="Personal" disabled><option>Personal</option></Field>
          <Field label="Website" defaultValue="studio" error="Enter a full URL." />
        </Surface>
        <Surface variant="raised">
          <EmptyState action={<Button size="sm" icon={Plus}>Add a reference</Button>}>No references yet</EmptyState>
        </Surface>

        <Bubble>How should I present these two marks?</Bubble>
        <MediaGrid>
          <MediaCard label="Gemini" badge={1}
            actions={<IconButton label="Open Gemini" href="/brand/models/google-gemini.png" icon={ArrowUpRight} />} media={{ media: { root: "remote", url: "/brand/models/google-gemini.png" }, width: 250, height: 250 }} />
          <MediaCard label="Higgsfield" badge={2} fit="contain" media={{ media: { root: "remote", url: "/brand/models/higgsfield.png" }, width: 160, height: 168 }} />
          <MediaCard label="Wordmark" media={null} />
        </MediaGrid>
        <Prose>{answer}</Prose>
      </div>
    </Surface>
  );
}

export default function DesignPage() {
  return <main className="grid md:grid-cols-2"><Specimens theme="dark" /><Specimens theme="light" /></main>;
}
