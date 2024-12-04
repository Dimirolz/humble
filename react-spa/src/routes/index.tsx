import { createFileRoute } from "@tanstack/react-router"
import MoonIcon from '../assets/moon.svg?react'
import EyeIcon from '../assets/eyeSmall.svg?react'
import ReflectIcon from '../assets/reflect.svg?react'
import TimeIcon from '../assets/timeQuarter.svg?react'
import BounceIcon from '../assets/signOut.svg?react'
import UserIcon from '../assets/user.svg?react'
import FilterIcon from '../assets/filter.svg?react'
import GlobeIcon from '../assets/globe.svg?react'
import CalendarIcon from '../assets/calendar.svg?react'
import SettingsIcon from '../assets/settings.svg?react'
import { ReactNode } from "react"
import { cn } from "../utils"

export const Route = createFileRoute('/')({
    component: Index,
})

function Index() {
    return (
        <div className="bg-[#1A1A1A] h-full w-full text-[#F9F9F9]">
            <div className="container">
                <Header />
                <Metrics />
            </div>
        </div>
    )
}

const Metrics = () => {
    return (
        <section className="flex rounded-[24px] overflow-hidden gap-1">
            <Metric icon={<EyeIcon />} label="Total Views" value="14.6k" change="-2.3k" isChangeNegative={true} />
            <Metric icon={<UserIcon />} label="Total Visitors" value="3.6k" change="-118" isChangeNegative={true} />
            <Metric icon={<ReflectIcon />} label="Views per Visits" value="4.3" change="+0.8" />
            <Metric icon={<TimeIcon />} label="Visit Duration" value="3:02" change="+0:08" />
            <Metric icon={<BounceIcon />} label="Bounce Rate" value="35.4%" change="+3.8%" isChangeNegative />
        </section>
    )
}

interface IMetricProps {
    icon: ReactNode
    label: string
    value: string
    change: string
    isChangeNegative?: boolean
}

const Metric = ({ icon, label, value, change, isChangeNegative }: IMetricProps) => {
    return (
        <div className={cn("flex bg-[#282828] p-2 flex-1 items-center justify-center")}>
            <div className="flex flex-col gap-1">
                <div className="flex gap-2 items-center">
                    <div>{icon}</div>
                    <span className="text-[22px] font-medium">{value}</span>
                    <div className={cn("text-[#26A055] bg-[#26A0551A] leading-none p-[6px] rounded-[4px] font-semibold", {
                        "text-[#BB402A] bg-[#BB402A1A]": isChangeNegative
                    })}>{change}</div>
                </div>
                {label}
            </div>
        </div>
    )
}

const Button = ({ className, active, children }: { className?: string, active?: boolean, children?: ReactNode }) => {
    return (
        <button className={cn("flex items-center bg-[rgba(60,60,60,0.80)] justify-center gap-2 rounded-[10px] px-[20px] py-3", {
            "text-[#4CC9F0] bg-[#464646]": active
        }, className)}>
            {children}
        </button>
    )
}

const Header = () => {
    return (
        <header className="flex justify-between p-10">
            <div className="flex gap-3 items-center">
                <GlobeIcon />
                <div className="flex items-end gap-3">
                    <span className="text-[24px] font-bold leading-none">dimailin.com</span>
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
                    <Button>
                        1D
                    </Button>
                    <Button>
                        1W
                    </Button>
                    <Button>
                        1M
                    </Button>
                    <Button active>
                        1Y
                    </Button>
                    <Button>
                        <CalendarIcon />
                    </Button>
                    <Button>
                        <SettingsIcon />
                    </Button>
                </div>
            </div>
        </header>
    )
}