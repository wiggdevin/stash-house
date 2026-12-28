import { Collection } from "@/inspiration/Collection";

export const metadata = { title: "Inspiration" };

export default async function CollectionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Collection key={id} id={id} />;
}
