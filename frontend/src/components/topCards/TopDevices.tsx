import { useSearch } from "@tanstack/react-router"
import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"
import { useQuery } from "@tanstack/react-query"
import { devicesQueryOptions } from "../../api/dashboard"
import { calculatePercentages } from "../../utils"

type TopDevicesProps = {
    className?: string
}

export const TopDevices = ({ className }: TopDevicesProps) => {
    const { from, to } = useSearch({ from: '/' });
    const devicesQuery = useQuery(devicesQueryOptions(from, to));
    const devicesData = calculatePercentages(devicesQuery.data?.device_sizes);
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
