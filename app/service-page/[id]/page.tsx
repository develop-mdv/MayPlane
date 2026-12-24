import { PanelAuth } from '@/components/panel-auth';
import { ServicePageView } from '@/components/service-page-view';

export default async function Page({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <PanelAuth>
      <ServicePageView id={id} />
    </PanelAuth>
  );
}
