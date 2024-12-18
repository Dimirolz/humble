import { pagesData } from "../../utils/data"
import { Card } from "../base/Card"
import { DataRow } from "../base/DataRow"

type TopPagesProps = {
    className?: string
}
export const TopPages = ({ className }: TopPagesProps) => {
    return (
        <Card className={className} title="Top Pages">
            {pagesData.map((page) => (
                <DataRow title={page.title} key={page.title} value={page.value} percent={page.percent} />
            ))}
        </Card>
    )
}