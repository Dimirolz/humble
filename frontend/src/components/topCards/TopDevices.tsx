import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"
import { devicesQueryOptions } from "../../api/dashboard"
import { calculatePercentages } from "../../utils"
import { useRangeData } from "../../hooks/useRangeData"

type TopDevicesProps = {
    className?: string
}

const deviceIcons: Record<string, string> = {
    'desktop': 'desktop.svg',
    'mobile': 'mobile.svg',
    'tablet': 'tablet.svg',
    'laptop': 'laptop.svg',
}

export const TopDevices = ({ className }: TopDevicesProps) => {
    const { data } = useRangeData(devicesQueryOptions);
    const devicesData = calculatePercentages(data);
    return (
        <Card className={className} title="Devices">
            {devicesData.map((device) => (
                <DataRow
                    icon={deviceIcons[device.Title.toLowerCase()] || ''}
                    key={device.Title}
                    variant="short"
                    title={device.Title}
                    value={device.Count.toString()}
                    percent={device.Percent}
                />
            ))}
        </Card>
    )
}
