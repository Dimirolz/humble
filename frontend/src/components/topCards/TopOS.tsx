import { osData } from "../../utils/data"
import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"

type TopOSProps = {
    className?: string
}

export const TopOS = ({ className }: TopOSProps) => {
    return (
        <Card className={className} title="OS">
            {osData.map((os) => (
                <DataRow key={os.title} icon={os.icon} variant="short" title={os.title} value={os.value} percent={os.percent} />
            ))}
        </Card>
    )
}
