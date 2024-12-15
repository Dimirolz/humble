import { createFileRoute } from '@tanstack/react-router';
import MoonIcon from '../assets/moon.svg?react';
import EyeIcon from '../assets/eyeSmall.svg?react';
import ReflectIcon from '../assets/reflect.svg?react';
import ExpandIcon from '../assets/expand.svg?react';
import TimeIcon from '../assets/timeQuarter.svg?react';
import LinkIcon from '../assets/link.svg';
import BounceIcon from '../assets/signOut.svg?react';
import UserIcon from '../assets/user.svg?react';
import FilterIcon from '../assets/filter.svg?react';
import GlobeIcon from '../assets/globe.svg?react';
import CalendarIcon from '../assets/calendar.svg?react';
import SettingsIcon from '../assets/settings.svg?react';
import { ReactNode } from 'react';
import { cn } from '../utils';
import { Dashboard } from '../components/Dashboard';
import { browserData, deviceData, eventData, locationData, osData, pagesData, sourcesData, utmData } from '../utils/data';

export const Route = createFileRoute('/')({
  component: Index,
});

function Index() {
  return (
    <div className="bg-[#1A1B1C] h-full w-full text-[#F9F9F9]">
      <div className="container">
        <Header />
        <Metrics />
        {/* <Dashboard /> */}
        {/* TODO: we can rewrite those to grid */}
        <div className="mt-6 flex gap-6">
          <TopSources />
          <TopPages />
        </div>
        <div className="mt-6 flex gap-6">
          <TopBrowsers />
          <TopDevices />
          <TopOS />
        </div>
        <div className="mt-6 flex gap-6">
          <TopLocations />
          <TopEvents />
        </div>
        <div className="mt-6 flex gap-6">
          <TopUTM />
        </div>
      </div>
    </div>
  );
}


const DataTable = () => {
  return (
    <table>
      <thead>
        <tr>
          <th className="text-left">Sources</th>
          <th className="text-right">Views</th>
          <th className="text-right">Visitors</th>
          <th className="text-right">Avg time</th>
          <th className="text-right">Engagement</th>
        </tr>
      </thead>
      <tbody>
        {utmData.map((utm) => (
          <tr className="group">
            <td>
              <BarItem isLong title={utm.title} percent={utm.views.percent} />
            </td>
            <td >
              <ValueWithPercent className="justify-end" value={utm.views.value} percent={utm.views.percent} />
            </td>
            <td >
              <ValueWithPercent className="justify-end" value={utm.visitors.value} percent={utm.visitors.percent} />
            </td>
            <td className="text-right">
              <span className="text-[18px]">{utm.avgTime}</span>
            </td>
            <td className="text-right">
              <span className="text-[18px]">{utm.engagement}%</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const TopUTM = () => {
  return (
    <Card title="UTM Tags">
      <DataTable />
    </Card>
  )
}

const TopLocations = () => {
  return (
    <Card title="Locations">
      {locationData.map((location) => (
        <DataRow hasBgAccent3Color isFlagIcon icon={location.icon} title={location.title} value={location.value} percent={location.percent} />
      ))}
    </Card>
  )
}
const TopEvents = () => {
  return (
    <Card title="Events">
      {eventData.map((event) => (
        <DataRow variant="short" title={event.title} value={event.value} />
      ))}
    </Card>
  )
}

const TopBrowsers = () => {
  return (
    <Card title="Browsers">
      {browserData.map((browser) => (
        <DataRow icon={browser.icon} variant="short" title={browser.title} value={browser.value} percent={browser.percent} />
      ))}
    </Card>
  )
}
const TopDevices = () => {
  return (
    <Card title="Devices">
      {deviceData.map((device) => (
        <DataRow icon={device.icon} variant="short" title={device.title} value={device.value} percent={device.percent} />
      ))}
    </Card>
  )
}
const TopOS = () => {
  return (
    <Card title="OS">
      {osData.map((os) => (
        <DataRow icon={os.icon} variant="short" title={os.title} value={os.value} percent={os.percent} />
      ))}
    </Card>
  )
}

const TopPages = () => {
  return (
    <Card title="Top Pages">
      {pagesData.map((page) => (
        <DataRow title={page.title} value={page.value} percent={page.percent} />
      ))}
    </Card>
  )
}

const TopSources = () => {
  return (
    <Card title="Sources">
      {sourcesData.map((source) => (
        <DataRow hasBgAccent3Color icon={source.icon} title={source.title} value={source.value} percent={source.percent} />
      ))}
    </Card>
  )
}

const BarItem = ({ percent, icon, isFlagIcon, isShort, title, isLong, hasBgAccent3Color }: { icon?: string, isFlagIcon?: boolean, title: string, hasBgAccent3Color?: boolean, isShort?: boolean, isLong?: boolean, percent?: number }) => {
  return (
    <div className="flex-1 relative flex items-center">
      <div className={cn("pl-3 transition-all group-hover:translate-x-1 flex items-center gap-2", { "pl-0": isShort })}>
        {icon && <img src={icon} className={cn("w-5 h-5", { "w-7": isFlagIcon, 'w-[24px] h-[24px]': isShort })} />}
        <span className="z-2">
          {title}
        </span>
      </div>
      {isLong && <div className={cn("top-0 h-full rounded-[8px] bg-[#0BAFE2] opacity-10 group-hover:opacity-30 absolute", { "bg-[#9596FF]": hasBgAccent3Color })} style={{ width: `${percent}%` }} />}
    </div>
  )
}

const ValueWithPercent = ({ value, isShort, percent, className }: { value: string, isShort?: boolean, percent?: number, className?: string }) => (
  <div className={cn("flex gap-2 items-center transition-all", className)}>
    <span className={cn("text-right text-[18px] font-medium group-hover:text-[#4CC9F0] transition-all group-hover:-translate-x-1", { "text-[16px]": isShort })}>{value}</span>
    {percent && <div className="flex justify-center items-center w-9 font-medium h-[28px] rounded-[4px] bg-[#3C3C3C] group-hover:bg-[#464646] transition-all">
      <span className="text-[10px]">{percent}%</span>
    </div>}
  </div>
)

// TODO: hasBgAccent3Color sounds like my worst prop name in the history
const DataRow = ({ title, isFlagIcon, icon, percent, value, variant = 'long', hasBgAccent3Color }: { hasBgAccent3Color?: boolean, isFlagIcon?: boolean, title: string, icon?: string, value: string, percent?: number, variant?: 'short' | 'long' }) => {
  const isLong = variant === 'long';
  const isShort = variant === 'short';
  return (
    <div className="flex group min-h-[34px]">
      <BarItem title={title} isFlagIcon={isFlagIcon} isShort={isShort} isLong={isLong} hasBgAccent3Color={hasBgAccent3Color} percent={percent} icon={icon} />
      <ValueWithPercent value={value} percent={percent} isShort={isShort} />
    </div>
  )
}

const Card = ({ title, children }: { title: string, children?: ReactNode }) => {
  return (
    <section className="rounded-[24px] flex flex-col flex-1 bg-[#252629] p-[24px]">
      <div className="flex justify-between">
        <h3 className="font-medium text-[18px] leading-none">{title}</h3>
        <span className="text-[14px] leading-none">visitors</span>
      </div>
      <div className="flex flex-col flex-1 gap-2 mb-4 mt-7">
        {children}
      </div>
      <div className="flex w-full justify-end">
        <ShowMoreButton />
      </div>
    </section>
  )
}

const ShowMoreButton = () => {
  return (
    <button className="w-7 h-7 flex justify-center hover:text-[#4CC9F0] items-center group">
      <ExpandIcon className="transition-all group-hover:scale-125" />
    </button>
  )
}



const Metrics = () => {
  return (
    <section className="flex rounded-[24px] overflow-hidden gap-1">
      <Metric
        icon={<EyeIcon />}
        label="Total Views"
        value="14.6k"
        change="-2.3k"
        isChangeNegative={true}
      />
      <Metric
        icon={<UserIcon />}
        label="Total Visitors"
        value="3.6k"
        change="-118"
        isChangeNegative={true}
      />
      <Metric
        icon={<ReflectIcon />}
        label="Views per Visits"
        value="4.3"
        change="+0.8"
      />
      <Metric
        icon={<TimeIcon />}
        label="Visit Duration"
        value="3:02"
        change="+0:08"
      />
      <Metric
        icon={<BounceIcon />}
        label="Bounce Rate"
        value="35.4%"
        change="+3.8%"
        isChangeNegative
      />
    </section>
  );
};

interface IMetricProps {
  icon: ReactNode;
  label: string;
  value: string;
  change: string;
  isChangeNegative?: boolean;
}

const Metric = ({
  icon,
  label,
  value,
  change,
  isChangeNegative,
}: IMetricProps) => {
  return (
    <div
      className={cn('flex bg-[#252629] p-3 flex-1 items-center justify-center')}
    >
      <div className="flex flex-col gap-1">
        <div className="flex gap-2 items-center">
          <div>{icon}</div>
          <span className="text-[22px] font-medium">{value}</span>
          <div
            className={cn(
              'text-[#26A055] bg-[#26A0551A] leading-none p-[6px] rounded-[4px] font-semibold',
              {
                'text-[#BB402A] bg-[#BB402A1A]': isChangeNegative,
              },
            )}
          >
            {change}
          </div>
        </div>
        <span className="leading-none text-[14px]">{label}</span>
      </div>
    </div>
  );
};

const Button = ({
  className,
  active,
  children,
}: {
  className?: string;
  active?: boolean;
  children?: ReactNode;
}) => {
  return (
    <button
      className={cn(
        'flex items-center bg-[rgba(58,61,64,0.80)] justify-center gap-2 rounded-[10px] px-[20px] py-3',
        {
          'text-[#4CC9F0] bg-[#43454A]': active,
        },
        className,
      )}
    >
      {children}
    </button>
  );
};

const Header = () => {
  return (
    <header className="flex justify-between py-10">
      <div className="flex gap-3 items-center">
        <GlobeIcon />
        <div className="flex items-end gap-3">
          <span className="text-[24px] font-bold leading-none">
            dimailin.com
          </span>
          <div className="flex items-center gap-2">
            <div className="w-2 h-2 bg-[#06D6A0] rounded-full" />
            <span className="leading-none">4 online</span>
          </div>
        </div>
      </div>
      <div className="flex gap-7">
        <div className="flex gap-4">
          <button className="text-[#464646]">
            <MoonIcon />
          </button>
          <Button>
            <FilterIcon />
            <span>Filter</span>
          </Button>
        </div>
        <div className="flex gap-2">
          <Button>1D</Button>
          <Button>1W</Button>
          <Button>1M</Button>
          <Button active>1Y</Button>
          <Button>
            <CalendarIcon />
          </Button>
          <Button>
            <SettingsIcon />
          </Button>
        </div>
      </div>
    </header>
  );
};
