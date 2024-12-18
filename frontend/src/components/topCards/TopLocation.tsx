import { locationData } from "../../utils/data"
import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"

type TopLocationsProps = {
    className?: string
}

export const TopLocations = ({ className }: TopLocationsProps) => {
    return (
        <Card className={className} title="Locations">
            {locationData.map((location) => (
                <DataRow hasBgAccent3Color key={location.title} isFlagIcon icon={location.icon} title={location.title} value={location.value} percent={location.percent} />
            ))}
        </Card>
    )
}