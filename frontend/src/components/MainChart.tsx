import { Line } from 'react-chartjs-2';

import {
  CategoryScale,
  ChartData,
  Chart as ChartJS,
  Filler,
  LinearScale,
  LineElement,
  PointElement,
  Title,
  Tooltip,
} from 'chart.js';
import { cn } from '../utils';

ChartJS.register(
  Filler,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
);

const data: ChartData<'line', number[], string> = {
  labels: [
    '10 PM',
    '12PM',
    '02AM',
    '04AM',
    '06AM',
    '08AM',
    '10AM',
    '12AM',
    '02PM',
    '04PM',
    '06 PM',
    '08 PM',
    '10 PM',
  ],
  datasets: [
    {
      label: 'Views',
      data: [
        3200, 4000, 3800, 2800, 3900, 3200, 3600, 2300, 3000, 3200, 3500, 3300,
        2000,
      ],
      borderColor: '#0BAFE2',
      backgroundColor: (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 400);
        gradient.addColorStop(0, 'rgba(76, 201, 240, 0.05)');
        gradient.addColorStop(1, 'rgba(44, 116, 138, 0)');
        return gradient;
      },
      fill: true,
      pointRadius: 0,
      tension: 0.4,
      yAxisID: 'y_pageviews',
    },
    {
      label: 'Visitors',
      data: [
        2400, 2200, 2500, 2300, 2600, 2800, 3200, 3000, 2900, 3300, 3600, 4200,
        4000,
      ],
      borderColor: '#9596FF',
      backgroundColor: (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 400);
        gradient.addColorStop(0, 'rgba(149, 150, 255, 0.05)');
        gradient.addColorStop(1, 'rgba(89, 90, 153, 0)');
        return gradient;
      },
      fill: true,
      tension: 0.4,
      pointRadius: 0,
      yAxisID: 'y_visits',
    },
    {
      label: 'Visit Duration',
      data: [
        2400, 2500, 2300, 2600, 2700, 2900, 3100, 3200, 3000, 3100, 3500, 3700, 3900
      ],
      borderColor: '#06D6A0',
      backgroundColor: (context) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 200); 
        gradient.addColorStop(0, 'rgba(6, 214, 160, 0.2)');
        gradient.addColorStop(1, 'rgba(3, 112, 84, 0)');
        return gradient;
      },
      fill: true,
      tension: 0.4,
      pointRadius: 0,
      yAxisID: 'y_visit_duration',
    },
    {
      label: 'Engagement Rate',
      data: [
        800, 1000, 1200, 1100, 900, 2000, 1600, 1400, 1300, 1500, 2000, 1500,
        1600,
      ],
      borderColor: '#ADC178',
      backgroundColor: (context: any) => {
        const ctx = context.chart.ctx;
        const gradient = ctx.createLinearGradient(0, 0, 0, 400);
        gradient.addColorStop(0, 'rgba(173, 193, 120, 0.05)');
        gradient.addColorStop(1, 'rgba(82, 91, 57, 0)');
        return gradient;
      },
      fill: true,
      tension: 0.4,
      pointRadius: 0,
      yAxisID: 'y_bounce_rate',
    },
  ],
};

type MainChartProps = {
  className?: string
}

export const MainChart = ({className}: MainChartProps) => {
  return (
    <section className={cn("rounded-3xl bg-primary p-7", className)}>
      <div className="flex justify-between">
        <h2 className="text-[18px] font-medium">Dashboard</h2>
        <div className="flex gap-2">
          <ActionButton color="accent" title="Views" />
          <ActionButton color="accent3" title="Visitors" />
          <ActionButton color="green" title="Visit Durations" />
          <ActionButton color="brown" title="Engagement Rate" />
        </div>
      </div>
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
                      return (value / 1000) + 'k';
                    }
                    return value;
                  }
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
    </section>
  );
};

const ActionButton = ({
  color,
  title,
}: {
  color: 'accent' | 'accent3' | 'green' | 'brown';
  title: string;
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
    <button className="flex rounded-full items-center gap-[10px] p-1 pl-2 pr-3 border border-[rgba(249,249,249,0.30)]">
      <div
        className={cn('min-w-[14px] min-h-[14px] rounded-full', colorClass)}
      />
      <span className="leading-1 text-[14px]">{title}</span>
    </button>
  );
};