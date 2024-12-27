import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { loginRequest } from '../api/auth';
import EyeIcon from '../assets/eye.svg?react';
import Input from '../components/base/Input';
import { cn } from '../utils';
import { todayPretty } from '.';
import { thirtyDaysAgoPretty } from '.';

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
    onSuccess: () => {
      navigate({
        to: '/',
        search: {
          from: thirtyDaysAgoPretty,
          to: todayPretty,
          device: 'browsers',
          page: 'entry_pages',
          location: 'cities',
        }
      });
    },
  });

  const onSubmit = (data: LoginInputs) => {
    loginMutation.mutate(data);
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="flex gap-6 flex-col justify-center items-center w-full">
        <h1 className="text-textColor tp-header text-center">Log in</h1>
        <form onSubmit={handleSubmit(onSubmit)} className="rounded-xl max-w-[460px] flex flex-col gap-10 w-full bg-tertiaryLight p-10">
          <div className="flex flex-col">
            <label className="flex flex-col gap-2 text-textColor tp-semibold">
              Email
              <Input {...register("email")} type="email" id="email" placeholder="user@site.com" />
            </label>
            {errors.email && <span className="text-red text-sm mt-1">{errors.email.message}</span>}
          </div>
          <div className="flex flex-col">
            <label className="gap-2 flex flex-col text-textColor tp-semibold">
              Password
              <PasswordInput {...register("password")} id="password" placeholder="********" />
            </label>
            {errors.password && <span className="text-red text-sm mt-1">{errors.password.message}</span>}
          </div>
          {loginMutation.isError && (
            <div className="text-red text-center -mb-[10px]">{loginMutation.error.message}</div>
          )}
          <button 
            type="submit" 
            disabled={loginMutation.isPending}
            className="bg-button text-textColor py-[14px] px-[24px] rounded-md disabled:opacity-50"
          >
            {loginMutation.isPending ? 'Logging in...' : 'Log in'}
          </button>
        </form>
      </div>
    </div>
  );
}

const PasswordInput = ({ ...rest }) => {
  const [isVisiblePassword, setIsVisiblePassword] = useState(false)
  const toggleIsVisiblePassword = () => {
    setIsVisiblePassword(!isVisiblePassword)
  }
  return (
    <div className="relative">
      <Input className="pr-[44px]" type={isVisiblePassword ? "text" : "password"} {...rest} />
      <button type="button" className={cn("absolute right-[14px] top-1/2 -translate-y-1/2 text-tertiaryLight", { "text-textColor": isVisiblePassword })}
        onClick={toggleIsVisiblePassword}>
        <EyeIcon />
      </button>
    </div>
  )
}
