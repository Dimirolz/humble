import { useForm, SubmitHandler } from 'react-hook-form';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import EyeIcon from '../assets/eye.svg?react'
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { loginRequest } from '../api/auth';
import { InputHTMLAttributes, useState } from 'react';
import { cn } from '../utils';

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
    onSuccess: ({ accessToken, refreshToken }) => {
      localStorage.setItem('accessToken', accessToken);
      localStorage.setItem('refreshToken', refreshToken);
      navigate({
        to: '/index-old',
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
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="flex gap-6 flex-col justify-center items-center w-full">
        <h1 className="text-textColor text-[48px] font-bold text-center">Log in</h1>
        <form onSubmit={handleSubmit(onSubmit)} className="rounded-xl max-w-[460px] flex flex-col gap-10 w-full bg-tertiaryLight p-10">
          <div className="flex flex-col">
            <label className="flex flex-col gap-2 text-textColor text-[16px] font-bold">
              Email
              <Input {...register("email")} type="email" id="email" placeholder="user@site.com" />
            </label>
          </div>
          <div className="flex flex-col">
            <label className="gap-2 flex flex-col text-textColor text-[16px] font-bold">
              Password
              <PasswordInput {...register("password")} id="password" placeholder="********" />
            </label>
          </div>
          {loginMutation.isError && (
            <div className="text-red text-center -mb-[10px]">{loginMutation.error.message}</div>
          )}
          <button className="bg-button text-textColor py-[14px] px-[24px] rounded-md">
            Log in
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
      <button type="button" className={cn("absolute right-[14px] top-1/2 -translate-y-1/2 text-tertiary", { "text-textColor": isVisiblePassword })}
        onClick={toggleIsVisiblePassword}>
        <EyeIcon />
      </button>
    </div>
  )
}

interface IInputProps extends InputHTMLAttributes<HTMLInputElement> {
  className?: string
}

const Input = ({ className, ...rest }: IInputProps) => {
  return (
    <input {...rest} className={cn("bg-primary w-full text-[20px] font-normal placeholder:text-tertiary p-[14px] rounded-md", className)} />
  )
}