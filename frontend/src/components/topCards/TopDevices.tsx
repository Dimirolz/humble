import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"
import { devicesQueryOptions } from "../../api/dashboard"
import { calculatePercentages } from "../../utils"
import { useRangeData } from "../../hooks/useRangeData"

type TopDevicesProps = {
    className?: string
}

export const TopDevices = ({ className }: TopDevicesProps) => {
    const { data } = useRangeData(devicesQueryOptions);
    const devicesData = calculatePercentages(data?.device_sizes);
    return (
        <Card className={className} title="Devices">
            {devicesData.map((device) => (
                <DataRow
                    // icon={device.icon}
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
