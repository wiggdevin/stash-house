import { Button, EmptyState } from "@/ui";

export default function NotFound() {
  return (
    <main className="grid min-h-dvh place-items-center">
      <EmptyState action={<Button href="/">Go to library</Button>}>
        <h1 className="text-foreground">Page not found</h1>
      </EmptyState>
    </main>
  );
}
