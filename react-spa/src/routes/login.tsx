import { useForm, SubmitHandler } from 'react-hook-form';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';

export const Route = createFileRoute('/login')({
  component: Login,
});

const loginSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
});

type LoginInputs = z.infer<typeof loginSchema>;

function Login() {
  const { register, handleSubmit, formState: { errors } } = useForm<LoginInputs>({
    resolver: zodResolver(loginSchema),
  });
  const navigate = useNavigate();

  const loginMutation = useMutation({
    mutationFn: async (data: LoginInputs) => {
      // TODO: Replace this with your actual API call
      await new Promise(resolve => setTimeout(resolve, 1000)); // Simulating API delay
      if (data.email === 'error@example.com') {
        throw new Error('Invalid credentials');
      }
      return { success: true };
    },
    onSuccess: () => {
      navigate({
        to: '/',
        search: {
          from: '2024-01-01',
          to: '2024-10-06',
          device: 'browsers',
          page: 'entry_pages',
          location: 'cities',
        }
      });
    },
  });

  const onSubmit: SubmitHandler<LoginInputs> = (data) => {
    loginMutation.mutate(data);
  };

  return (
    <div className="flex items-center justify-center min-h-screen bg-gray-100">
      <div className="p-6 bg-white rounded shadow-md">
        <h2 className="text-2xl font-bold mb-4">Login</h2>
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
          <div>
            <label htmlFor="email" className="block mb-1">Email</label>
            <input
              {...register("email")}
              type="email"
              id="email"
              className="w-full px-3 py-2 border rounded"
            />
            {errors.email && <span className="text-red-500 text-sm">{errors.email.message}</span>}
          </div>
          <div>
            <label htmlFor="password" className="block mb-1">Password</label>
            <input
              {...register("password")}
              type="password"
              id="password"
              className="w-full px-3 py-2 border rounded"
            />
            {errors.password && <span className="text-red-500 text-sm">{errors.password.message}</span>}
          </div>
          <button 
            type="submit" 
            className="w-full py-2 px-4 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:bg-blue-300"
            disabled={loginMutation.isPending}
          >
            {loginMutation.isPending ? 'Logging in...' : 'Log In'}
          </button>
          {loginMutation.isError && (
            <div className="text-red-500 text-sm">{loginMutation.error.message}</div>
          )}
        </form>
      </div>
    </div>
  );
}
