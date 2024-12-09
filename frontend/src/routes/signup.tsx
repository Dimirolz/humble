import { useForm, SubmitHandler } from 'react-hook-form';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { signupRequest } from '../api/auth';

export const Route = createFileRoute('/signup')({
  component: Signup,
});

const signupSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  confirmPassword: z.string().min(6, "Password must be at least 6 characters"),
}).refine((data) => data.password === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

type SignupInputs = z.infer<typeof signupSchema>;

function Signup() {
  const { register, handleSubmit, formState: { errors } } = useForm<SignupInputs>({
    resolver: zodResolver(signupSchema),
  });
  const navigate = useNavigate();

  const signupMutation = useMutation({
    mutationFn: signupRequest,
    onSuccess: ({accessToken, refreshToken}) => {
      localStorage.setItem('accessToken', accessToken);
      localStorage.setItem('refreshToken', refreshToken);
      navigate({ to: '/', search: { from: '2024-01-01', to: '2024-10-06', device: 'browsers', page: 'entry_pages', location: 'cities' } });
    },
  });

  const onSubmit: SubmitHandler<SignupInputs> = (data) => {
    signupMutation.mutate(data);
  };

  return (
    <div className="signup flex items-center justify-center min-h-screen bg-gray-100">
      <div className="signup__container p-6 bg-white rounded shadow-md">
        <h2 className="signup__title text-2xl font-bold mb-4">Sign Up</h2>
        <form onSubmit={handleSubmit(onSubmit)} className="signup__form space-y-4">
          <div className="signup__form-group">
            <label htmlFor="email" className="signup__label block mb-1">Email</label>
            <input
              {...register("email")}
              type="email"
              id="email"
              className="signup__input signup__input--email w-full px-3 py-2 border rounded"
            />
            {errors.email && <span className="signup__error text-red-500 text-sm">{errors.email.message}</span>}
          </div>
          <div className="signup__form-group">
            <label htmlFor="password" className="signup__label block mb-1">Password</label>
            <input
              {...register("password")}
              type="password"
              id="password"
              className="signup__input signup__input--password w-full px-3 py-2 border rounded"
            />
            {errors.password && <span className="signup__error text-red-500 text-sm">{errors.password.message}</span>}
          </div>
          <div className="signup__form-group">
            <label htmlFor="confirmPassword" className="signup__label block mb-1">Confirm Password</label>
            <input
              {...register("confirmPassword")}
              type="password"
              id="confirmPassword"
              className="signup__input signup__input--confirm-password w-full px-3 py-2 border rounded"
            />
            {errors.confirmPassword && <span className="signup__error text-red-500 text-sm">{errors.confirmPassword.message}</span>}
          </div>
          <button 
            type="submit" 
            className={`signup__button ${signupMutation.isPending ? 'signup__button--loading' : ''} w-full py-2 px-4 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:bg-blue-300`}
            disabled={signupMutation.isPending}
          >
            {signupMutation.isPending ? 'Signing up...' : 'Sign Up'}
          </button>
          {signupMutation.isError && (
            <div className="signup__error signup__error--global text-red-500 text-sm">{signupMutation.error.message}</div>
          )}
        </form>
      </div>
    </div>
  );
}