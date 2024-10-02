import { useForm, SubmitHandler } from 'react-hook-form';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { loginRequest } from '../api/auth';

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
    mutationFn: loginRequest,
    onSuccess: ({accessToken, refreshToken}) => {
      localStorage.setItem('accessToken', accessToken);
      localStorage.setItem('refreshToken', refreshToken);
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
    <div className="login flex items-center justify-center min-h-screen bg-gray-100">
      <div className="login__container p-6 bg-white rounded shadow-md">
        <h2 className="login__title text-2xl font-bold mb-4">Login</h2>
        <form onSubmit={handleSubmit(onSubmit)} className="login__form space-y-4">
          <div className="login__form-group">
            <label htmlFor="email" className="login__label block mb-1">Email</label>
            <input
              {...register("email")}
              type="email"
              id="email"
              className="login__input login__input--email w-full px-3 py-2 border rounded"
            />
            {errors.email && <span className="login__error text-red-500 text-sm">{errors.email.message}</span>}
          </div>
          <div className="login__form-group">
            <label htmlFor="password" className="login__label block mb-1">Password</label>
            <input
              {...register("password")}
              type="password"
              id="password"
              className="login__input login__input--password w-full px-3 py-2 border rounded"
            />
            {errors.password && <span className="login__error text-red-500 text-sm">{errors.password.message}</span>}
          </div>
          <button 
            type="submit" 
            className={`login__button ${loginMutation.isPending ? 'login__button--loading' : ''} w-full py-2 px-4 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:bg-blue-300`}
            disabled={loginMutation.isPending}
          >
            {loginMutation.isPending ? 'Logging in...' : 'Log In'}
          </button>
          {loginMutation.isError && (
            <div className="login__error login__error--global text-red-500 text-sm">{loginMutation.error.message}</div>
          )}
        </form>
      </div>
    </div>
  );
}
