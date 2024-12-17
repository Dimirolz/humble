import { createFileRoute } from '@tanstack/react-router';
import { Metrics } from '../components/Metrics';
import { Header } from '../components/Header';
import { TopSources } from '../components/topCards/TopSources';
import { TopPages } from '../components/topCards/TopPages';
import { TopDevices } from '../components/topCards/TopDevices';
import { TopOS } from '../components/topCards/TopOS';
import { TopLocations } from '../components/topCards/TopLocation';
import { TopUTM } from '../components/topCards/TopUTM';
import { TopEvents } from '../components/topCards/TopEvents';
import { TopBrowsers } from '../components/topCards/TopBrowsers';
import { MainChart } from '../components/MainChart';

export const Route = createFileRoute('/')({
  component: Index,
});

function Index() {
  return (
    <div className="bg-background h-full w-full text-textColor pb-6">
      <div className="container">
        <Header />
        <div className="mt-6 grid grid-cols-6 gap-6">
          <Metrics className="col-span-6" />
          <MainChart className="col-span-6" />
          <TopSources className="col-span-3" />
          <TopPages className="col-span-3" />
          <TopBrowsers className="col-span-2" />
          <TopDevices className="col-span-2" />
          <TopOS className="col-span-2" />
          <TopLocations className="col-span-3" />
          <TopEvents className="col-span-3" />
          <TopUTM className="col-span-6" />
        </div>
      </div>
    </div>
  );
}

