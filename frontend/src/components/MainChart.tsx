// @ts-expect-error
import { Line } from 'react-chartjs-2';
import { useState } from 'react';

import {
  CategoryScale,
  Chart as ChartJS,
  Filler,
  LinearScale,
  LineElement,
  PointElement,
  Title,
  Tooltip,
} from 'chart.js';
import { cn, exhaustiveCheck } from '../utils';
import { TopStat } from '../api/dashboard';

ChartJS.register(
  Filler,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
);

type MainChartProps = {
  className?: string;
  metrics: TopStat[];
  labels: string[];
};

export const MainChart = ({ metrics, labels, className }: MainChartProps) => {
  const [activeMetrics, setActiveMetrics] = useState<
    Set<TopStat['graph_metric']>
  >(new Set(['pageviews', 'visitors', 'visit_duration', 'engagement_rate']));

  const toggleMetric = (metric: TopStat['graph_metric']) => {
    setActiveMetrics((prev) => {
      const next = new Set(prev);
      if (next.has(metric)) {
        next.delete(metric);
      } else {
        next.add(metric);
      }
      return next;
    });
  };

  const data = {
    labels,
    datasets: metrics
      .filter(
        (metric) =>
          metric.graph_metric !== 'views_per_visit' &&
          activeMetrics.has(metric.graph_metric),
      )
      .map((metric) => ({
        label: metric.name,
        data: metric.plot,
        borderColor: getMetricColor(metric.graph_metric),
        backgroundColor: getMetricBackgroundColor(metric.graph_metric),
        borderWidth: 2,
        yAxisID: getYAxisId(metric.graph_metric),
        fill: true,
        tension: 0.4,
        pointRadius: 0,
        pointHoverBorderWidth: 2,
        pointHoverBackgroundColor: '#fbfbfb',
        pointHoverRadius: 5,
      })),
  };
  return (
    <section className={cn('rounded-3xl bg-primary p-7', className)}>
      <div className="flex justify-between">
        <h2 className="tp-medium" title="Dashboard">
          Dashboard
        </h2>
        <div className="flex gap-2">
          <ActionButton
            color="accent"
            title="Views"
            active={activeMetrics.has('pageviews')}
            onClick={() => toggleMetric('pageviews')}
          />
          <ActionButton
            color="accent3"
            title="Visitors"
            active={activeMetrics.has('visitors')}
            onClick={() => toggleMetric('visitors')}
          />
          <ActionButton
            color="green"
            title="Visit Durations"
            active={activeMetrics.has('visit_duration')}
            onClick={() => toggleMetric('visit_duration')}
          />
          <ActionButton
            color="brown"
            title="Engagement Rate"
            active={activeMetrics.has('engagement_rate')}
            onClick={() => toggleMetric('engagement_rate')}
          />
        </div>
      </div>
      {activeMetrics.size > 0 && (
        <div className="mt-6 flex w-full h-[350px]">
          <Line
            data={data}
            id="chart"
            options={{
              responsive: true,
              maintainAspectRatio: false,
              interaction: {
                mode: 'index',
                intersect: false,
              },
              plugins: {
                tooltip: {
                  backgroundColor: 'rgba(0, 0, 0, 0.8)',
                  padding: 12,
                  titleColor: '#fff',
                  titleFont: {
                    size: 14,
                    weight: 'normal',
                  },
                  bodyColor: '#fff',
                  bodyFont: {
                    size: 13,
                  },
                  displayColors: false,
                },
                legend: {
                  display: false,
                },
              },
              scales: {
                x: {
                  grid: {
                    display: false,
                  },
                  ticks: {
                    color: '#666',
                  },
                },
                y_pageviews: {
                  beginAtZero: true,
                  grid: {
                    color: 'rgba(200, 200, 200, 0.1)',
                  },
                  ticks: {
                    color: '#666',
                    callback: (value: number) => {
                      if (value >= 1000) {
                        return value / 1000 + 'k';
                      }
                      return value;
                    },
                  },
                },
                y_visits: {
                  display: false,
                },
                y_visit_duration: {
                  display: false,
                },
                y_bounce_rate: {
                  display: false,
                },
              },
            }}
          />
        </div>
      )}
    </section>
  );
};

const ActionButton = ({
  color,
  title,
  active,
  onClick,
}: {
  color: 'accent' | 'accent3' | 'green' | 'brown';
  title: string;
  onClick: () => void;
  active?: boolean;
}) => {
  const colorClass = (() => {
    switch (color) {
      case 'accent':
        return 'bg-accent';
      case 'accent3':
        return 'bg-accent3';
      case 'green':
        return 'bg-green';
      case 'brown':
        return 'bg-brown';
    }
  })();
  return (
    <button
      className={cn(
        'flex rounded-full items-center opacity-70 hover:opacity-100 transition-opacity duration-200 gap-[10px] p-2 pr-3 border border-[rgba(249,249,249,0.30)]',
        { 'opacity-100 bg-tertiaryLight border-tertiaryLight': active },
      )}
      onClick={onClick}
    >
      <div
        className={cn('min-w-[14px] min-h-[14px] rounded-full', colorClass)}
      />
      <span className="tp-normal">{title}</span>
    </button>
  );
};

function getMetricColor(metric: TopStat['graph_metric']) {
  switch (metric) {
    case 'pageviews':
      return '#0BAFE2';
    case 'visitors':
      return '#9596FF';
    case 'visit_duration':
      return '#06D6A0';
    case 'engagement_rate':
      return '#ADC178';
  }
}

function getMetricBackgroundColor(metric: TopStat['graph_metric']) {
  switch (metric) {
    case 'pageviews':
      return (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 400);
        gradient.addColorStop(0, 'rgba(76, 201, 240, 0.05)');
        gradient.addColorStop(1, 'rgba(44, 116, 138, 0)');
        return gradient;
      };
    case 'visitors':
      return (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 400);
        gradient.addColorStop(0, 'rgba(149, 150, 255, 0.05)');
        gradient.addColorStop(1, 'rgba(89, 90, 153, 0)');
        return gradient;
      };
    case 'visit_duration':
      return (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 200);
        gradient.addColorStop(0, 'rgba(6, 214, 160, 0.2)');
        gradient.addColorStop(1, 'rgba(3, 112, 84, 0)');
        return gradient;
      };
    case 'engagement_rate':
      return (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 400);
        gradient.addColorStop(0, 'rgba(173, 193, 120, 0.05)');
        gradient.addColorStop(1, 'rgba(82, 91, 57, 0)');
        return gradient;
      };
    case 'views_per_visit':
      return undefined;
    default:
      exhaustiveCheck(metric);
  }
}

function getYAxisId(metric: TopStat['graph_metric']) {
  switch (metric) {
    case 'pageviews':
      return 'y_pageviews';
    case 'visitors':
      return 'y_visits';
    case 'visit_duration':
      return 'y_visit_duration';
    case 'engagement_rate':
      return 'y_bounce_rate';
    case 'views_per_visit':
      return undefined;
    default:
      exhaustiveCheck(metric);
  }
}
