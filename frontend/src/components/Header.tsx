import { Link } from '@tanstack/react-router';
import dayjs from 'dayjs';
import CalendarIcon from '../assets/calendar.svg?react';
import FilterIcon from '../assets/filter.svg?react';
import GlobeIcon from '../assets/globe.svg?react';
import MoonIcon from '../assets/moon.svg?react';
import { Button } from './base/Button';
import { useRangeData } from '../hooks/useRangeData';
import { onlineQueryOptions } from '../api/dashboard';

export const Header = () => {
  let { data } = useRangeData(onlineQueryOptions)
  return (
    <header className="flex justify-between py-10">
      <div className="flex gap-3 items-center">
        <GlobeIcon />
        <div className="flex items-end gap-3">
          <span className="text-[24px] font-bold leading-none">
            dimailin.com
          </span>
          <div className="flex items-center gap-2 mb-1">
            <div className="w-2 h-2 bg-green rounded-full" />
            {data === undefined && <div className="w-2 h-2" />}
            <span className="leading-none">{data} online</span>
          </div>
        </div>
      </div>
      <div className="flex gap-7">
        <div className="flex gap-4">
          <button className="text-tertiaryLight">
            <MoonIcon />
          </button>
          <Button className="tp-normal px-5">
            <FilterIcon />
            <span>Filter</span>
          </Button>
        </div>
        <div className="flex gap-2">
          <DaySelector />
          <Button>
            <CalendarIcon />
          </Button>
          {/* <Button>
            <SettingsIcon />
          </Button> */}
        </div>
      </div>
    </header>
  );
};

const periodMap = {
  d: 'days',
  w: 'weeks',
  m: 'months',
  y: 'years',
} as const;

function getDateFromPeriod(period: '1d' | '1w' | '1m' | '1y') {
  return dayjs()
    .subtract(1, periodMap[period.charAt(1) as keyof typeof periodMap])
    .format('YYYY-MM-DD');
}

function getDateToPeriod() {
  return dayjs().format('YYYY-MM-DD');
}

function DaySelector() {
  const options = [
    { label: '1D', value: '1d' },
    { label: '1W', value: '1w' },
    { label: '1M', value: '1m' },
    { label: '1Y', value: '1y' },
  ];
  return (
    <>
      {options.map((option) => (
        <Link
          key={option.value}
          search={(prev) => ({
            ...prev,
            from: getDateFromPeriod(option.value as '1d' | '1w' | '1m' | '1y'),
            to: getDateToPeriod(),
          })}
          to="/"
          className="flex items-center bg-forBlurButtonsAndBlocks justify-center gap-2 tp-normal rounded-[10px] w-[52px] h-[38px]"
          activeProps={{
            className: 'text-accent bg-tertiaryLight',
          }}
        >
          {option.label}
        </Link>
      ))}
    </>
  );
}
