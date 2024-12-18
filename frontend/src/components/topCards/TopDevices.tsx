import { deviceData } from "../../utils/data"
import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"

type TopDevicesProps = {
    className?: string
}

export const TopDevices = ({ className }: TopDevicesProps) => {
    return (
        <Card className={className} title="Devices">
            {deviceData.map((device) => (
                <DataRow
                    icon={device.icon}
                    key={device.title}
                    variant="short"
                    title={device.title}
                    value={device.value}
                    percent={device.percent}
                />
            ))}
        </Card>
    )
}
