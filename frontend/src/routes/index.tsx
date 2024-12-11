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

const TopUTM = () => {
  return (
    <Card title="UTM Tags">
      {/* TODO: continue there. let's start with simple markup and move from this. divs or tables? */}
    </Card>
  )
}

const TopLocations = () => {
  return (
    <Card title="Locations">
      <DataRow hasBgAccent3Color isFlagIcon icon="/icons/usa.svg" title="USA" value="1.4k" percent={32} />
      <DataRow hasBgAccent3Color isFlagIcon icon="/icons/germany.svg" title="Germany" value="845" percent={24} />
      <DataRow hasBgAccent3Color isFlagIcon icon="/icons/belgium.svg" title="Belgium" value="655" percent={20} />
      <DataRow hasBgAccent3Color isFlagIcon icon="/icons/georgia.svg" title="Georgia" value="349" percent={16} />
      <DataRow hasBgAccent3Color isFlagIcon icon="/icons/australia.svg" title="Australie" value="221" percent={11} />
      <DataRow hasBgAccent3Color isFlagIcon icon="/icons/japan.svg" title="Japan" value="143" percent={4} />
      <DataRow hasBgAccent3Color isFlagIcon icon="/icons/france.svg" title="France" value="143" percent={3} />
    </Card>
  )
}
const TopEvents = () => {
  return (
    <Card title="Events">
      <DataRow variant="short" title="Logged in" value="226" />
      <DataRow variant="short" title="Affiliate" value="198" />
      <DataRow variant="short" title="Registration completed" value="174" />
      <DataRow variant="short" title="Logged out" value="155" />
      <DataRow variant="short" title="Registration" value="134" />
      <DataRow variant="short" title="Member invited" value="121" />
      <DataRow variant="short" title="Resent registration email" value="98" />
    </Card>
  )
}

const TopBrowsers = () => {
  return (
    <Card title="Browsers">
      <DataRow icon="/icons/chrome.svg" variant="short" title="Chrome" value="443" percent={45} />
      <DataRow icon="/icons/firefox.svg" variant="short" title="Firefox" value="243" percent={23} />
      <DataRow icon="/icons/safari.svg" variant="short" title="Safari" value="112" percent={14} />
      <DataRow icon="/icons/opera.svg" variant="short" title="Opera" value="85" percent={9} />
      <DataRow icon="/icons/tor.svg" variant="short" title="Tor" value="41" percent={4} />
    </Card>
  )
}
const TopDevices = () => {
  return (
    <Card title="Devices">
      <DataRow icon="/icons/laptop.svg" variant="short" title="Laptop" value="854" percent={54} />
      <DataRow icon="/icons/desktop.svg" variant="short" title="Desktop" value="533" percent={32} />
      <DataRow icon="/icons/mobile.svg" variant="short" title="Mobile" value="112" percent={12} />
      <DataRow icon="/icons/tablet.svg" variant="short" title="Tablet" value="3" percent={4} />
    </Card>
  )
}
const TopOS = () => {
  return (
    <Card title="OS">
      <DataRow icon="/icons/windows.svg" variant="short" title="Windows" value="896" percent={68} />
      <DataRow icon="/icons/macos.svg" variant="short" title="MacOS" value="224" percent={15} />
      <DataRow icon="/icons/android.svg" variant="short" title="Android" value="86" percent={9} />
      <DataRow icon="/icons/ios.svg" variant="short" title="iOS" value="32" percent={3} />
      <DataRow icon="/icons/linux.png" variant="short" title="Linux" value="21" percent={1} />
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
      <DataRow hasBgAccent3Color icon={LinkIcon} title="Direct / Unknown" value="1.3k" percent={35} />
      <DataRow hasBgAccent3Color icon="/icons/bing.png" title="Bing" value="884" percent={20} />
      <DataRow hasBgAccent3Color icon="/icons/github.png" title="GitHub" value="772" percent={16} />
      <DataRow hasBgAccent3Color icon="/icons/chatgpt.png" title="ChatGPT" value="510" percent={12} />
      <DataRow hasBgAccent3Color icon="/icons/twitter.png" title="X" value="321" percent={9} />
      <DataRow hasBgAccent3Color icon="/icons/duckduckgo.png" title="DuckDuckGo" value="140" percent={6} />
      <DataRow hasBgAccent3Color icon="/icons/reddit.png" title="Reddit" value="856" percent={1} />
    </Card>
  )
}

// TODO: hasBgAccent3Color sounds like my worst prop name in the history
const DataRow = ({ title, isFlagIcon, icon, percent, value, variant = 'long', hasBgAccent3Color }: { hasBgAccent3Color?: boolean, isFlagIcon?: boolean, title: string, icon?: string, value: string, percent?: number, variant?: 'short' | 'long' }) => {
  const isLong = variant === 'long';
  const isShort = variant === 'short';
  return (
    <div className="flex group min-h-[34px]">
      <div className="flex-1 relative flex items-center">
        <div className={cn("pl-3 transition-all group-hover:translate-x-1 flex items-center gap-2", { "pl-0": isShort })}>
          {icon && <img src={icon} className={cn("w-5 h-5", { "w-7": isFlagIcon, 'w-[24px] h-[24px]': isShort })} />}
          <span className="z-2">
            {title}
          </span>
        </div>
        {isLong && <div className={cn("top-0 h-full rounded-[8px] bg-[#0BAFE2] opacity-10 group-hover:opacity-30 absolute", { "bg-[#9596FF]": hasBgAccent3Color })} style={{ width: `${percent}%` }} />}
      </div>
      <div className="flex gap-2 items-center transition-all">
        <span className={cn("text-right text-[18px] font-medium group-hover:text-[#4CC9F0] transition-all group-hover:-translate-x-1", { "text-[16px]": isShort })}>{value}</span>
        {percent && <div className="flex justify-center items-center w-9 font-medium h-[28px] rounded-[4px] bg-[#3C3C3C] group-hover:bg-[#464646] transition-all">
          <span className="text-[10px]">{percent}%</span>
        </div>}
      </div>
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
