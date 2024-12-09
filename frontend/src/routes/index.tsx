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

export const Route = createFileRoute('/')({
  component: Index,
});

function Index() {
  return (
    <div className="bg-[#1A1A1A] h-full w-full text-[#F9F9F9]">
      <div className="container">
        <Header />
        <Metrics />
        {/* <Dashboard /> */}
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
      </div>
    </div>
  );
}
const TopLocations = () => {
  return (
    <Card title="Browsers">
      <DataRow title="USA" value="1.4k" percent={32} />
      <DataRow title="Germany" value="845" percent={24} />
      <DataRow title="Belgium" value="655" percent={20} />
      <DataRow title="Georgia" value="349" percent={16} />
      <DataRow title="Australie" value="221" percent={11} />
      <DataRow title="Japan" value="143" percent={4} />
      <DataRow title="France" value="143" percent={3} />
    </Card>
  )
}
const TopEvents = () => {
  return (
    <Card title="Browsers">
      <DataRow title="Logged in" value="226" />
      <DataRow title="Affiliate" value="198" />
      <DataRow title="Registration completed" value="174"/>
      <DataRow title="Logged out" value="155" />
      <DataRow title="Registration" value="134" />
      <DataRow title="Member invited" value="121" />
      <DataRow title="Resent registration email" value="98" />
    </Card>
  )
}

const TopBrowsers = () => {
  return (
    <Card title="Browsers">
      <DataRow title="Chrome" value="443" percent={45} />
      <DataRow title="Firefox" value="243" percent={23} />
      <DataRow title="Safari" value="112" percent={14} />
      <DataRow title="Opera" value="85" percent={9} />
      <DataRow title="Tor" value="41" percent={4} />
    </Card>
  )
}
const TopDevices = () => {
  return (
    <Card title="Devices">
      <DataRow title="Laptop" value="854" percent={54} />
      <DataRow title="Desktop" value="533" percent={32} />
      <DataRow title="Mobile" value="112" percent={12} />
      <DataRow title="Tablet" value="3" percent={4} />
    </Card>
  )
}
const TopOS = () => {
  return (
    <Card title="OS">
      <DataRow title="Windows" value="896" percent={68} />
      <DataRow title="MacOS" value="224" percent={15} />
      <DataRow title="Android" value="86" percent={9} />
      <DataRow title="iOS" value="32" percent={3} />
      <DataRow title="Linux" value="21" percent={1} />
    </Card>
  )
}

const TopPages = () => {
  return (
    <Card title="Top Pages">
      <DataRow title="/" value="5.4k" percent={35} />
      <DataRow title="/dashboard" value="5.2k" percent={28} />
      <DataRow title="/sites" value="4.7k" percent={14} />
      <DataRow title="/dashboard/settings/general" value="4.0k" percent={9} />
      <DataRow title="/share/dashboard" value="3.5k" percent={6} />
      <DataRow title="/register" value="1.4k" percent={3} />
      <DataRow title="/docs" value="856" percent={1} />
    </Card>
  )
}

const TopSources = () => {
  return (
    <Card title="Sources">
      <DataRow icon={LinkIcon} title="Direct / Unknown" value="1.3k" percent={35} />
      <DataRow icon="/icons/bing.png" title="Bing" value="884" percent={20} />
      <DataRow icon="/icons/github.png" title="GitHub" value="772" percent={16} />
      <DataRow icon="/icons/chatgpt.png" title="ChatGPT" value="510" percent={12} />
      <DataRow icon="/icons/twitter.png" title="X" value="321" percent={9} />
      <DataRow icon="/icons/duckduckgo.png" title="DuckDuckGo" value="140" percent={6} />
      <DataRow icon="/icons/reddit.png" title="Reddit" value="856" percent={1} />
    </Card>
  )
}

const DataRow = ({ title, icon, percent, value, variant = 'long' }: { title: string, icon?: string, value: string, percent?: number, variant?: 'short' | 'long' }) => {
  const isLong = variant === 'long';
  return (
    <div className="flex group">
      <div className="flex-1 relative flex items-center">
        <div className="pl-3 transition-all group-hover:translate-x-1 flex items-center gap-2">
          {icon && <img src={icon} className="w-4 h-4" />}
          <span className="z-2">
            {title}
          </span>
        </div>
        {isLong && <div className="top-0 h-full rounded-[8px] bg-[#4CC9F0] opacity-10 group-hover:opacity-30 absolute" style={{ width: `${percent}%` }} />}
      </div>
      <div className="flex gap-2 items-center transition-all">
        <span className="text-right text-[18px] font-medium group-hover:text-[#4CC9F0] transition-all group-hover:-translate-x-1">{value}</span>
        {percent && <div className="flex justify-center items-center w-10 h-[34px] rounded-[4px] bg-[#3C3C3C] group-hover:bg-[#464646] transition-all">
          <span className="text-[10px]">{percent}%</span>
        </div>}
      </div>
    </div>
  )
}

const Card = ({ title, children }: { title: string, children?: ReactNode }) => {
  return (
    <section className="rounded-[24px] flex-1 bg-[#282828] p-[24px]">
      <div className="flex justify-between">
        <h3 className="font-medium text-[18px] leading-none">{title}</h3>
        <span className="text-[14px] leading-none">visitors</span>
      </div>
      <div className="flex flex-col gap-2 mt-7">
        {children}
      </div>
      <div className="flex w-full justify-end pt-7">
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
      className={cn('flex bg-[#282828] p-3 flex-1 items-center justify-center')}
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
        'flex items-center bg-[rgba(60,60,60,0.80)] justify-center gap-2 rounded-[10px] px-[20px] py-3',
        {
          'text-[#4CC9F0] bg-[#464646]': active,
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
