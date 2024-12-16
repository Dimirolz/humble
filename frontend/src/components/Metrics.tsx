import { cn } from "../utils";
import { Metric } from "./base/Metric";
import EyeIcon from '../assets/eyeSmall.svg?react';
import ReflectIcon from '../assets/reflect.svg?react';
import TimeIcon from '../assets/timeQuarter.svg?react';
import BounceIcon from '../assets/signOut.svg?react';
import UserIcon from '../assets/user.svg?react';

type MetricsProps = {
  className?: string
}

export const Metrics = ({ className }: MetricsProps) => {
  return (
    <section className={cn("flex rounded-3xl overflow-hidden gap-1", className)}>
      <Metric
        icon={<EyeIcon />}
        label="Total Views"
        value="14.6k"
        change="-2.3k"
        isChangeNegative={true}
      />
      <Metric
        icon={<UserIcon />}
        label="Total Visitors"
        value="3.6k"
        change="-118"
        isChangeNegative={true}
      />
      <Metric
        icon={<ReflectIcon />}
        label="Views per Visits"
        value="4.3"
        change="+0.8"
      />
      <Metric
        icon={<TimeIcon />}
        label="Visit Duration"
        value="3:02"
        change="+0:08"
      />
      <Metric
        icon={<BounceIcon />}
        label="Engagement Rate"
        value="35.4%"
        change="+3.8%"
        isChangeNegative
      />
    </section>
  );
};
