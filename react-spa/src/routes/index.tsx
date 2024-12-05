import { createFileRoute } from '@tanstack/react-router';
import MoonIcon from '../assets/moon.svg?react';
import EyeIcon from '../assets/eyeSmall.svg?react';
import ReflectIcon from '../assets/reflect.svg?react';
import TimeIcon from '../assets/timeQuarter.svg?react';
import BounceIcon from '../assets/signOut.svg?react';
import UserIcon from '../assets/user.svg?react';
import FilterIcon from '../assets/filter.svg?react';
import GlobeIcon from '../assets/globe.svg?react';
import CalendarIcon from '../assets/calendar.svg?react';
import SettingsIcon from '../assets/settings.svg?react';
import { ReactNode } from 'react';
import { cn } from '../utils';
import { Line } from 'react-chartjs-2';

import {
  CategoryScale,
  ChartData,
  Chart as ChartJS,
  Filler,
  LinearScale,
  LineElement,
  PointElement,
  Title,
  Tooltip,
} from 'chart.js';

ChartJS.register(
  Filler,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
);

export const Route = createFileRoute('/')({
  component: Index,
});

function Index() {
  return (
    <div className="bg-[#1A1A1A] h-full w-full text-[#F9F9F9]">
      <div className="container">
        <Header />
        <Metrics />
        <Dashboard />
      </div>
    </div>
  );
}

const data: ChartData<'line', number[], string> = {
  labels: [
    '10 PM',
    '12PM',
    '02AM',
    '04AM',
    '06AM',
    '08AM',
    '10AM',
    '12AM',
    '02PM',
    '04PM',
    '06 PM',
    '08 PM',
    '10 PM',
  ],
  datasets: [
    {
      label: 'Views',
      data: [
        3200, 4000, 3800, 2800, 3900, 3200, 3600, 2300, 3000, 3200, 3500, 3300,
        2000,
      ],
      borderColor: '#3b82f6',
      backgroundColor: (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 200);
        gradient.addColorStop(0, 'rgba(59, 130, 246, 0.5)');
        gradient.addColorStop(1, 'rgba(59, 130, 246, 0)');
        return gradient;
      },
      fill: true,
      tension: 0.5,
      yAxisID: 'y_pageviews',
    },
    {
      label: 'Visits',
      data: [
        2400, 2200, 2500, 2300, 2600, 2800, 3200, 3000, 2900, 3300, 3600, 4200,
        4000,
      ],
      borderColor: '#10b981',
      backgroundColor: (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 200);
        gradient.addColorStop(0, 'rgba(16, 185, 129, 0.5)');
        gradient.addColorStop(1, 'rgba(16, 185, 129, 0)');
        return gradient;
      },
      fill: true,
      tension: 0.5,
      yAxisID: 'y_visits',
    },
    {
      label: 'Bounce Rate',
      data: [
        800, 1000, 1200, 1100, 900, 2000, 1600, 1400, 1300, 1500, 2000, 1500,
        1600,
      ],
      borderColor: '#8b5cf6',
      backgroundColor: (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 200);
        gradient.addColorStop(0, 'rgba(139, 92, 246, 0.5)');
        gradient.addColorStop(1, 'rgba(139, 92, 246, 0)');
        return gradient;
      },
      fill: true,
      tension: 0.5,
      yAxisID: 'y_bounce_rate',
    },
  ],
};

const Dashboard = () => {
  return (
    <section className="rounded-[24px] bg-[#282828] mt-6 p-7">
      <div className="flex justify-between">
        <h2 className="text-[18px] font-medium">Dashboard</h2>
        <div className="flex gap-2">
          <ActionButton color="accent" title="Views" />
          <ActionButton color="accent3" title="Visitors" />
          <ActionButton color="green" title="Visit Durations" />
          <ActionButton color="mist" title="Bounce Rate" />
        </div>
      </div>
      <div className="mt-6">
        <Line
          data={data}
          id="chart"
          options={{
            responsive: true,
            interaction: {
              mode: 'index',
              intersect: false,
            },
            plugins: {
              tooltip: {
                backgroundColor: 'rgba(0, 0, 0, 0.8)',
                padding: 12,
                titleColor: '#fff',
                titleFont: {
                  size: 14,
                  weight: 'normal',
                },
                bodyColor: '#fff',
                bodyFont: {
                  size: 13,
                },
                displayColors: false,
              },
              legend: {
                display: false,
              },
            },
            scales: {
              x: {
                grid: {
                  display: false,
                },
                ticks: {
                  color: '#666',
                },
              },
              y_pageviews: {
                grid: {
                  color: 'rgba(200, 200, 200, 0.1)',
                },
                ticks: {
                  color: '#666',
                },
              },
              y_visits: {
                display: false,
              },
              y_bounce_rate: {
                display: false,
              },
            },
          }}
        />
      </div>
    </section>
  );
};

const ActionButton = ({
  color,
  title,
}: {
  color: 'accent' | 'accent3' | 'green' | 'mist';
  title: string;
}) => {
  const colorClass = (() => {
    switch (color) {
      case 'accent':
        return 'bg-[#4CC9F0]';
      case 'accent3':
        return 'bg-[#9596FF]';
      case 'green':
        return 'bg-[#06D6A0]';
      case 'mist':
        return 'bg-[#ADC178]';
    }
  })();
  return (
    <button className="flex rounded-full items-center gap-[10px] p-1 pl-2 pr-3 border border-[rgba(249,249,249,0.30)]">
      <div
        className={cn('min-w-[14px] min-h-[14px] rounded-full', colorClass)}
      />
      <span className="leading-1 text-[14px]">{title}</span>
    </button>
  );
};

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
      className={cn('flex bg-[#282828] p-2 flex-1 items-center justify-center')}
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
        {label}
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
    <header className="flex justify-between p-10">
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
