import MoonIcon from '../assets/moon.svg?react';
import FilterIcon from '../assets/filter.svg?react';
import GlobeIcon from '../assets/globe.svg?react';
import CalendarIcon from '../assets/calendar.svg?react';
import SettingsIcon from '../assets/settings.svg?react';
import { Button } from './base/Button';

export const Header = () => {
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