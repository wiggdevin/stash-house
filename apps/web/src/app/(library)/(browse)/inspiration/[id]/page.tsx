import { Collection } from "@/inspiration/Collection";

export default async function CollectionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Collection key={id} id={id} />;
}
