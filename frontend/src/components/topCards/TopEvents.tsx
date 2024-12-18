import { eventData } from "../../utils/data"
import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"

type TopEventsProps = {
    className?: string
}

export const TopEvents = ({ className }: TopEventsProps) => {
    return (
        <Card className={className} title="Events">
            {eventData.map((event) => (
                <DataRow variant="short" key={event.title} title={event.title} value={event.value} />
            ))}
        </Card>
    )
}